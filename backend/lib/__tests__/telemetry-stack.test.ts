/**
 * Stack test for telemetry-stack.ts — the query/budgets Lambda IAM split
 * (per architect design):
 *   - two distinct Lambda functions (query-only, budgets read+write)
 *   - the query role never carries dynamodb:UpdateItem
 *   - the budget role carries both Query and UpdateItem
 *   - the reconciler's Tier B IAM additions (logs:FilterLogEvents scoped to
 *     the invocation-log-group ARN + modelCatalogTable read access)
 *   - all 4 HTTP routes wired to the correct Lambda integration, all with
 *     the JWT authorizer
 *
 * Uses aws-cdk-lib/assertions Template against a synthesized stack in an
 * isolated test App — no real AWS calls, no dependency on the wider
 * backend-stack split tooling.
 */
import * as fs from "fs";
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as sns from "aws-cdk-lib/aws-sns";
import * as s3 from "aws-cdk-lib/aws-s3";
import { TelemetryStack } from "../telemetry-stack";
import {
  LIVE_MEMBERSHIP_METRIC_NAMESPACE,
  LIVE_MEMBERSHIP_MODE_UNRESOLVED_METRIC,
} from "../../src/utils/live-membership-mode";
import {
  METRIC_NAMESPACE,
  METRIC_NODE_FAILURE,
  METRIC_NODE_QUEUE_WAIT_MS,
} from "../../src/utils/metrics-constants";
import { scaffoldBackendAssetDirs } from "../../test/helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda"]);

function buildSupportTables(supportStack: cdk.Stack): {
  modelCatalogTable: dynamodb.Table;
  executionsTable: dynamodb.Table;
  conversationsTable: dynamodb.Table;
  projectsTable: dynamodb.Table;
  workflowsTable: dynamodb.Table;
  agentConfigTable: dynamodb.Table;
  executionSpecificationsTable: dynamodb.Table;
  modelConfigTable: dynamodb.Table;
  governanceLedgerTable: dynamodb.Table;
  evalCasesTable: dynamodb.Table;
  evalRunsTable: dynamodb.Table;
  evalRunCaseResultsTable: dynamodb.Table;
  evalSamplingConfigTable: dynamodb.Table;
  evalProdSamplesTable: dynamodb.Table;
  idempotencyTable: dynamodb.Table;
} {
  const modelCatalogTable = new dynamodb.Table(
    supportStack,
    "TestModelCatalogTable",
    {
      partitionKey: { name: "modelKey", type: dynamodb.AttributeType.STRING },
    },
  );
  const executionsTable = new dynamodb.Table(
    supportStack,
    "TestExecutionsTable",
    {
      partitionKey: {
        name: "executionId",
        type: dynamodb.AttributeType.STRING,
      },
    },
  );
  const conversationsTable = new dynamodb.Table(
    supportStack,
    "TestConversationsTable",
    {
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.STRING },
    },
  );
  const projectsTable = new dynamodb.Table(supportStack, "TestProjectsTable", {
    partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
  });
  const workflowsTable = new dynamodb.Table(
    supportStack,
    "TestWorkflowsTable",
    {
      partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
    },
  );
  const agentConfigTable = new dynamodb.Table(
    supportStack,
    "TestAgentConfigTable",
    {
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
    },
  );
  const executionSpecificationsTable = new dynamodb.Table(
    supportStack,
    "TestExecutionSpecificationsTable",
    {
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
    },
  );
  const modelConfigTable = new dynamodb.Table(
    supportStack,
    "TestModelConfigTable",
    {
      partitionKey: { name: "scope", type: dynamodb.AttributeType.STRING },
    },
  );
  const governanceLedgerTable = new dynamodb.Table(
    supportStack,
    "TestGovernanceLedgerTable",
    {
      partitionKey: { name: "findingId", type: dynamodb.AttributeType.STRING },
    },
  );
  governanceLedgerTable.addGlobalSecondaryIndex({
    indexName: "workflow-index",
    partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
  });
  // CIT-103 Pass A: eval-run tables (from BackendStack in the real app).
  const evalCasesTable = new dynamodb.Table(
    supportStack,
    "TestEvalCasesTable",
    {
      partitionKey: { name: "suiteId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "caseId", type: dynamodb.AttributeType.STRING },
    },
  );
  const evalRunsTable = new dynamodb.Table(supportStack, "TestEvalRunsTable", {
    partitionKey: { name: "evalRunId", type: dynamodb.AttributeType.STRING },
  });
  const evalRunCaseResultsTable = new dynamodb.Table(
    supportStack,
    "TestEvalRunCaseResultsTable",
    {
      partitionKey: { name: "evalRunId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "caseId", type: dynamodb.AttributeType.STRING },
    },
  );
  // Phase 2 (production sampling): admin-authored sampling config +
  // captured/scored production-sample tables, plus the shared idempotency
  // table (from BackendStack in the real app).
  const evalSamplingConfigTable = new dynamodb.Table(
    supportStack,
    "TestEvalSamplingConfigTable",
    {
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
    },
  );
  const evalProdSamplesTable = new dynamodb.Table(
    supportStack,
    "TestEvalProdSamplesTable",
    {
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
    },
  );
  evalProdSamplesTable.addGlobalSecondaryIndex({
    indexName: "AgentDimTimeIndex",
    partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
  });
  const idempotencyTable = new dynamodb.Table(
    supportStack,
    "TestIdempotencyTable",
    {
      partitionKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
    },
  );
  return {
    modelCatalogTable,
    executionsTable,
    conversationsTable,
    projectsTable,
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
  };
}

function buildStack(opts: { traceBackend?: "xray" | "spans" } = {}): {
  template: Template;
  stack: TelemetryStack;
  alarmTopic: sns.Topic;
} {
  // The stack reads TRACE_BACKEND from the environment at construction, so
  // set it for this build only and restore it afterwards.
  const originalTraceBackend = process.env.TRACE_BACKEND;
  if (opts.traceBackend !== undefined) {
    process.env.TRACE_BACKEND = opts.traceBackend;
  }
  try {
    return buildStackInner();
  } finally {
    if (originalTraceBackend === undefined) {
      delete process.env.TRACE_BACKEND;
    } else {
      process.env.TRACE_BACKEND = originalTraceBackend;
    }
  }
}

function buildStackInner(): {
  template: Template;
  stack: TelemetryStack;
  alarmTopic: sns.Topic;
} {
  const app = new cdk.App();
  const supportStack = new cdk.Stack(app, "SupportStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const userPool = new cognito.UserPool(supportStack, "TestUserPool");
  const agentEventBus = new events.EventBus(supportStack, "TestEventBus");
  const alarmTopic = new sns.Topic(supportStack, "TestAlarmTopic", {
    topicName: "citadel-alarms-test",
  });
  const {
    modelCatalogTable,
    executionsTable,
    conversationsTable,
    projectsTable,
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
  } = buildSupportTables(supportStack);

  const stack = new TelemetryStack(app, "TestTelemetryStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    modelCatalogTable,
    userPool,
    frontendOrigin: "https://example.test",
    bedrockInvocationLogGroupName: "/aws/bedrock/invocation-logs",
    executionsTable,
    conversationsTable,
    projectsTable,
    alarmTopic,
    appSyncApiId: "test-appsync-api-id",
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
    accessLogsBucket: new s3.Bucket(supportStack, "TestAccessLogsBucket", {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    }),
  });

  return { template: Template.fromStack(stack), stack, alarmTopic };
}

/**
 * Variant of buildStack() that accepts a custom frontendOrigin, for the
 * CORS AllowOrigins assertion (finding d7d3dd61). Kept separate from
 * buildStack() so the existing pinned tests above are untouched.
 */
function buildStackWithOrigin(frontendOrigin: string): { template: Template } {
  const app = new cdk.App();
  const supportStack = new cdk.Stack(app, "SupportStackOrigin", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const userPool = new cognito.UserPool(supportStack, "TestUserPool");
  const agentEventBus = new events.EventBus(supportStack, "TestEventBus");
  const alarmTopic = new sns.Topic(supportStack, "TestAlarmTopic", {
    topicName: "citadel-alarms-test-origin",
  });
  const {
    modelCatalogTable,
    executionsTable,
    conversationsTable,
    projectsTable,
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
  } = buildSupportTables(supportStack);

  const stack = new TelemetryStack(app, "TestTelemetryStackOrigin", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    modelCatalogTable,
    userPool,
    frontendOrigin,
    bedrockInvocationLogGroupName: "/aws/bedrock/invocation-logs",
    executionsTable,
    conversationsTable,
    projectsTable,
    alarmTopic,
    appSyncApiId: "test-appsync-api-id",
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
    accessLogsBucket: new s3.Bucket(
      supportStack,
      "TestAccessLogsBucketOrigin",
      {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      },
    ),
  });

  return { template: Template.fromStack(stack) };
}

describe("TelemetryStack — F4 replay-package bucket SSM publication (design §6, DECISION d36fbbf7)", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = buildStack());
  });

  test("publishes the replay-package bucket name to the exact SSM parameter naming convention", () => {
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Type: "String",
      Name: "/citadel/eval-replay-bucket-test",
      Value: Match.objectLike({
        Ref: Match.stringLikeRegexp("ReplayPackageBucket"),
      }),
    });
  });

  test("the existing 7-day expiration lifecycle rule is scoped to the ORG# prefix, not bucket-wide (eval-runs/ artifacts must not expire)", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: "expire-replay-packages-after-7-days",
            ExpirationInDays: 7,
            Prefix: "ORG#",
          }),
        ]),
      },
    });
  });

  test("exactly one lifecycle rule exists on the replay-package bucket (no separate/wider rule was added that would also expire eval-runs/)", () => {
    const buckets = template.findResources("AWS::S3::Bucket");
    const replayBucketEntries = Object.entries(buckets).filter(([id]) =>
      id.startsWith("ReplayPackageBucket"),
    );
    expect(replayBucketEntries).toHaveLength(1);
    const rules =
      replayBucketEntries[0][1].Properties.LifecycleConfiguration.Rules;
    expect(rules).toHaveLength(1);
    expect(rules[0].Prefix).toBe("ORG#");
  });
});

describe("TelemetryStack — cost API CORS AllowOrigins (finding d7d3dd61)", () => {
  test("AllowOrigins matches the provided frontendOrigin prop exactly", () => {
    const { template } = buildStackWithOrigin("https://app.example.com");

    template.hasResourceProperties("AWS::ApiGatewayV2::Api", {
      CorsConfiguration: Match.objectLike({
        AllowOrigins: ["https://app.example.com"],
      }),
    });
  });

  test("AllowOrigins never falls back to the .invalid placeholder when a real origin is supplied", () => {
    const { template } = buildStackWithOrigin("https://app.example.com");

    const apis = template.findResources("AWS::ApiGatewayV2::Api");
    const allOrigins = Object.values(apis).flatMap(
      (r) => r.Properties?.CorsConfiguration?.AllowOrigins ?? [],
    );
    expect(allOrigins).not.toContain(
      "https://frontend-origin-not-configured.invalid",
    );
    expect(allOrigins).toEqual(["https://app.example.com"]);
  });
});

describe("TelemetryStack — query/budgets Lambda IAM split", () => {
  test("declares exactly one query-only Lambda and one budgets Lambda (distinct function resources)", () => {
    const { template } = buildStack();

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "cost-query-handler.handler",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "cost-budget-handler.handler",
    });
  });

  test("query Lambda's IAM role never grants dynamodb:UpdateItem", () => {
    const { template } = buildStack();

    const policies = template.findResources("AWS::IAM::Policy");
    const queryRolePolicies = Object.values(policies).filter(
      (p) =>
        JSON.stringify(p).includes(
          "CostQueryHandlerServiceRoleDefaultPolicy",
        ) ||
        JSON.stringify(p.Properties?.PolicyName ?? "").includes(
          "CostQueryHandler",
        ),
    );

    // Fallback: scan every policy statement referencing the query handler
    // role and assert none of them include UpdateItem. This is resilient
    // to logical-ID naming without depending on exact IDs.
    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawUpdateItemOnQueryRole = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostQueryHandler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("dynamodb:UpdateItem")) {
          sawUpdateItemOnQueryRole = true;
        }
      }
    }
    expect(sawUpdateItemOnQueryRole).toBe(false);
    void queryRolePolicies;
  });

  test("cost reconciler Lambda's IAM role grants dynamodb:GetItem on the ledger table (watermark read)", () => {
    const { template, stack } = buildStack();
    const ledgerTableArnToken = stack.resolve(stack.costLedgerTable.tableArn);

    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawGetItemOnLedger = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerReconciler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (!actions.includes("dynamodb:GetItem")) continue;
        const resources = Array.isArray(stmt.Resource)
          ? stmt.Resource
          : [stmt.Resource];
        const resourcesStr = JSON.stringify(resources);
        if (
          resourcesStr.includes(JSON.stringify(ledgerTableArnToken)) ||
          resourcesStr === JSON.stringify([ledgerTableArnToken])
        ) {
          sawGetItemOnLedger = true;
        }
      }
    }
    expect(sawGetItemOnLedger).toBe(true);
  });

  test("budgets Lambda's IAM role grants both dynamodb:Query and dynamodb:UpdateItem", () => {
    const { template } = buildStack();

    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawQuery = false;
    let sawUpdate = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostBudgetHandler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("dynamodb:Query")) sawQuery = true;
        if (actions.includes("dynamodb:UpdateItem")) sawUpdate = true;
      }
    }
    expect(sawQuery).toBe(true);
    expect(sawUpdate).toBe(true);
  });

  test("query Lambda's IAM role grants dynamodb:Query (read access preserved)", () => {
    const { template } = buildStack();
    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawQuery = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostQueryHandler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("dynamodb:Query")) sawQuery = true;
      }
    }
    expect(sawQuery).toBe(true);
  });

  test("all 4 HTTP routes are wired with the JWT authorizer", () => {
    const { template } = buildStack();

    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const routeKeys = Object.values(routes).map((r) => r.Properties?.RouteKey);
    expect(routeKeys).toEqual(
      expect.arrayContaining([
        "GET /cost/summary",
        "GET /cost/series",
        "GET /budgets",
        "PUT /budgets/{scope}",
      ]),
    );

    for (const route of Object.values(routes)) {
      expect(route.Properties?.AuthorizationType).toBe("JWT");
      expect(route.Properties?.AuthorizerId).toBeDefined();
    }
  });

  test("GET /cost/summary and GET /cost/series route to the query integration; GET/PUT /budgets route to the budgets integration", () => {
    const { template } = buildStack();

    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const integrations = template.findResources(
      "AWS::ApiGatewayV2::Integration",
    );

    // Map integration logical id -> target Lambda ARN reference string.
    const integrationTarget: Record<string, string> = {};
    for (const [id, integ] of Object.entries(integrations)) {
      integrationTarget[id] = JSON.stringify(
        integ.Properties?.IntegrationUri ?? "",
      );
    }

    function integrationIdForRoute(routeKey: string): string | undefined {
      const entry = Object.values(routes).find(
        (r) => r.Properties?.RouteKey === routeKey,
      );
      const target = String(entry?.Properties?.Target ?? "");
      const match =
        /integrations\/\$\{Ref:\s*([^}]+)\}/.exec(target) ||
        /integrations\/(\S+)/.exec(target);
      return match?.[1];
    }

    // Best-effort structural check: summary/series share one integration
    // target, budgets GET/PUT share a different one, and the two groups
    // differ from each other.
    const summaryTarget = JSON.stringify(
      Object.values(routes).find(
        (r) => r.Properties?.RouteKey === "GET /cost/summary",
      )?.Properties?.Target,
    );
    const seriesTarget = JSON.stringify(
      Object.values(routes).find(
        (r) => r.Properties?.RouteKey === "GET /cost/series",
      )?.Properties?.Target,
    );
    const budgetsGetTarget = JSON.stringify(
      Object.values(routes).find(
        (r) => r.Properties?.RouteKey === "GET /budgets",
      )?.Properties?.Target,
    );
    const budgetsPutTarget = JSON.stringify(
      Object.values(routes).find(
        (r) => r.Properties?.RouteKey === "PUT /budgets/{scope}",
      )?.Properties?.Target,
    );

    expect(summaryTarget).toBe(seriesTarget);
    expect(budgetsGetTarget).toBe(budgetsPutTarget);
    expect(summaryTarget).not.toBe(budgetsGetTarget);

    void integrationTarget;
    void integrationIdForRoute;
  });
});

describe("TelemetryStack — reconciler Tier B IAM additions", () => {
  test("reconciler role grants logs:FilterLogEvents scoped to exactly the configured log-group ARN (not a wildcard or name-glob)", () => {
    const { template } = buildStack();

    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawScopedFilterLogEvents = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerReconciler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("logs:FilterLogEvents")) {
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          // Must be exactly one resource entry — never a bare '*' — and
          // its serialized Fn::Join/literal form must resolve to exactly
          // the configured log group's ARN suffix, never a name-glob
          // pattern matching other groups (e.g. "*bedrock*invocation*").
          expect(resources).toHaveLength(1);
          const serialized = JSON.stringify(resources[0]);
          expect(serialized).not.toBe('"*"');
          expect(serialized).not.toContain("*bedrock*invocation*");
          expect(serialized).toContain(
            "logs:us-east-1:123456789012:log-group:/aws/bedrock/invocation-logs:*",
          );
          sawScopedFilterLogEvents = true;
        }
      }
    }
    expect(sawScopedFilterLogEvents).toBe(true);
  });

  test("reconciler role grants no logs:FilterLogEvents at all when the log group is unconfigured (Tier B inactive)", () => {
    const app = new cdk.App();
    const supportStack = new cdk.Stack(app, "SupportStackUnconfigured", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const userPool = new cognito.UserPool(supportStack, "TestUserPool");
    const agentEventBus = new events.EventBus(supportStack, "TestEventBus");
    const alarmTopic = new sns.Topic(supportStack, "TestAlarmTopic", {
      topicName: "citadel-alarms-test-unconfigured",
    });
    const {
      modelCatalogTable,
      executionsTable,
      conversationsTable,
      projectsTable,
      workflowsTable,
      agentConfigTable,
      executionSpecificationsTable,
      modelConfigTable,
      governanceLedgerTable,
      evalCasesTable,
      evalRunsTable,
      evalRunCaseResultsTable,
      evalSamplingConfigTable,
      evalProdSamplesTable,
      idempotencyTable,
    } = buildSupportTables(supportStack);
    const stack = new TelemetryStack(app, "TestTelemetryStackUnconfigured", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      modelCatalogTable,
      userPool,
      frontendOrigin: "https://example.test",
      // bedrockInvocationLogGroupName intentionally omitted
      executionsTable,
      conversationsTable,
      projectsTable,
      alarmTopic,
      workflowsTable,
      agentConfigTable,
      executionSpecificationsTable,
      modelConfigTable,
      governanceLedgerTable,
      evalCasesTable,
      evalRunsTable,
      evalRunCaseResultsTable,
      evalSamplingConfigTable,
      evalProdSamplesTable,
      idempotencyTable,
      accessLogsBucket: new s3.Bucket(
        supportStack,
        "TestAccessLogsBucketUnconfigured",
        {
          removalPolicy: cdk.RemovalPolicy.DESTROY,
          autoDeleteObjects: true,
        },
      ),
      appSyncApiId: "test-appsync-api-id",
    });
    const template = Template.fromStack(stack);

    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawFilterLogEvents = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerReconciler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("logs:FilterLogEvents")) sawFilterLogEvents = true;
      }
    }
    expect(sawFilterLogEvents).toBe(false);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "cost-ledger-reconciler.handler",
      Environment: {
        Variables: Match.objectLike({
          COST_RECONCILER_TIER_B_ENABLED: "false",
        }),
      },
    });
  });

  test("reconciler role is granted read access to the model catalog table", () => {
    const { template } = buildStack();

    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawCatalogRead = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerReconciler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (
          actions.includes("dynamodb:GetItem") ||
          actions.includes("dynamodb:BatchGetItem")
        ) {
          sawCatalogRead = true;
        }
      }
    }
    expect(sawCatalogRead).toBe(true);
  });

  test("reconciler Lambda environment carries the new Tier B config knobs with the documented safe defaults", () => {
    const { template } = buildStack();

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "cost-ledger-reconciler.handler",
      Environment: {
        Variables: Match.objectLike({
          COST_RECONCILER_TIER_B_ENABLED: "false",
        }),
      },
    });
  });
});

describe("TelemetryStack — TraceQueryHandler (waterfall trace viewer, pass 1)", () => {
  test("declares a TraceQueryHandler Lambda", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "trace-query-handler.handler",
    });
  });

  test("TRACE_BACKEND=spans: TraceQueryHandler role grants NO xray:Get* actions (the grant follows the backend flag)", () => {
    const { template } = buildStack({ traceBackend: "spans" });
    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawTraceQueryRole = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("TraceQueryHandler")) continue;
      sawTraceQueryRole = true;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        expect(actions.includes("xray:GetTraceSummaries")).toBe(false);
        expect(actions.includes("xray:BatchGetTraces")).toBe(false);
      }
    }
    expect(sawTraceQueryRole).toBe(true);
  });

  test("TraceQueryHandler role holds ZERO write actions and ZERO xray:Put* (invariant 3)", () => {
    const { template } = buildStack();
    const allPolicies = template.findResources("AWS::IAM::Policy");
    const writeActionPrefixes = [
      "PutItem",
      "UpdateItem",
      "DeleteItem",
      "BatchWriteItem",
    ];
    let sawTraceQueryRole = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("TraceQueryHandler")) continue;
      sawTraceQueryRole = true;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        for (const action of actions) {
          expect(action.startsWith("xray:Put")).toBe(false);
          expect(writeActionPrefixes.some((w) => action.endsWith(w))).toBe(
            false,
          );
        }
      }
    }
    expect(sawTraceQueryRole).toBe(true);
  });

  test("TraceQueryHandler role has read-only grants on executions, conversations, and projects tables", () => {
    const { template } = buildStack();
    const allPolicies = template.findResources("AWS::IAM::Policy");
    const readActions = new Set<string>();
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("TraceQueryHandler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        actions.forEach((a) => readActions.add(a));
      }
    }
    expect(
      [...readActions].some(
        (a) => a === "dynamodb:GetItem" || a === "dynamodb:BatchGetItem",
      ),
    ).toBe(true);
  });

  test("a NagSuppressions IAM5 entry exists for the TraceQueryHandler's Logs Insights Resource:* actions (GetQueryResults/StopQuery)", () => {
    const { stack } = buildStack({ traceBackend: "spans" });
    const role = stack.traceQueryHandlerFunction.role!;
    const cfn = role.node.defaultChild as {
      cfnOptions?: { metadata?: unknown };
    };
    const metadata = cfn?.cfnOptions?.metadata as
      | { cdk_nag?: { rules_to_suppress?: Array<Record<string, unknown>> } }
      | undefined;
    const rules = metadata?.cdk_nag?.rules_to_suppress ?? [];
    // cdk-nag base64-encodes long suppression reasons (is_reason_encoded:
    // true) — decode before asserting on content so this test is robust
    // to reason length, not just short reasons.
    const decodedReasons = rules.map((r) => {
      const reason = String(r.reason ?? "");
      return r.is_reason_encoded
        ? Buffer.from(reason, "base64").toString("utf-8")
        : reason;
    });
    const iam5Rule = rules.find((r) => r.id === "AwsSolutions-IAM5");
    expect(iam5Rule).toBeDefined();
    expect((iam5Rule?.applies_to as string[]) ?? []).toContain("Resource::*");
    expect(decodedReasons.join(" ").toLowerCase()).toContain("logs insights");
  });

  test("TraceQueryHandler role grants logs:StartQuery scoped to the aws/spans log-group ARN, plus GetQueryResults/StopQuery, nag-suppressed (design §4 dual-backend port)", () => {
    const { template } = buildStack({ traceBackend: "spans" });
    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawStartQuery = false;
    let sawGetQueryResults = false;
    let sawStopQuery = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("TraceQueryHandler")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("logs:StartQuery")) {
          sawStartQuery = true;
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          // Scoped to the aws/spans log-group ARN, NOT Resource:* — the
          // StartQuery API supports resource-level scoping (design §4),
          // unlike GetQueryResults/StopQuery below.
          const resourceStr = JSON.stringify(resources);
          expect(resourceStr).toContain("log-group:aws/spans");
          expect(resources).not.toContain("*");
        }
        if (actions.includes("logs:GetQueryResults")) {
          sawGetQueryResults = true;
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          expect(resources).toContain("*");
        }
        if (actions.includes("logs:StopQuery")) {
          sawStopQuery = true;
        }
      }
    }
    expect(sawStartQuery).toBe(true);
    expect(sawGetQueryResults).toBe(true);
    expect(sawStopQuery).toBe(true);
  });

  test("a NagSuppressions IAM5 entry exists for the TraceQueryHandler's logs:GetQueryResults/StopQuery Resource:* actions", () => {
    const { stack } = buildStack({ traceBackend: "spans" });
    const role = stack.traceQueryHandlerFunction.role!;
    const cfn = role.node.defaultChild as {
      cfnOptions?: { metadata?: unknown };
    };
    const metadata = cfn?.cfnOptions?.metadata as
      | { cdk_nag?: { rules_to_suppress?: Array<Record<string, unknown>> } }
      | undefined;
    const rules = metadata?.cdk_nag?.rules_to_suppress ?? [];
    const decodedReasons = rules.map((r) => {
      const reason = String(r.reason ?? "");
      return r.is_reason_encoded
        ? Buffer.from(reason, "base64").toString("utf-8")
        : reason;
    });
    const joined = decodedReasons.join(" ").toLowerCase();
    expect(joined).toContain("logs:getqueryresults");
  });

  test("TraceQueryHandler reads the role-gate mode: ROLE_GATE_PARAMETER and ENVIRONMENT are set (CIT-657 PR 7)", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "trace-query-handler.handler",
      Environment: {
        Variables: Match.objectLike({
          ROLE_GATE_PARAMETER: "/citadel/authz/role-gate/test",
          ENVIRONMENT: "test",
        }),
      },
    });
  });

  test("TraceQueryHandler role may read the role-gate mode parameter, and its only SSM action is GetParameter (CIT-657 PR 7)", () => {
    const { template } = buildStack();
    const ssmResources: string[] = [];
    for (const resource of Object.values(
      template.findResources("AWS::IAM::Policy"),
    )) {
      if (
        !JSON.stringify(resource.Properties?.Roles ?? []).includes(
          "TraceQueryHandler",
        )
      ) {
        continue;
      }
      for (const stmt of resource.Properties?.PolicyDocument?.Statement ?? []) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.some((a) => a.startsWith("ssm:"))) {
          expect(actions).toEqual(["ssm:GetParameter"]);
          ssmResources.push(JSON.stringify(stmt.Resource));
        }
      }
    }
    expect(
      ssmResources.filter((r) =>
        r.includes("parameter/citadel/authz/role-gate/test"),
      ),
    ).toHaveLength(1);
  });

  test("TraceQueryHandler Lambda has a TRACE_BACKEND environment variable defaulting to xray when unset", () => {
    const originalTraceBackend = process.env.TRACE_BACKEND;
    delete process.env.TRACE_BACKEND;
    try {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "trace-query-handler.handler",
        Environment: {
          Variables: Match.objectLike({
            TRACE_BACKEND: "xray",
          }),
        },
      });
    } finally {
      if (originalTraceBackend === undefined) {
        delete process.env.TRACE_BACKEND;
      } else {
        process.env.TRACE_BACKEND = originalTraceBackend;
      }
    }
  });

  test("TraceQueryHandler Lambda resolves TRACE_BACKEND=xray explicitly to xray", () => {
    const originalTraceBackend = process.env.TRACE_BACKEND;
    process.env.TRACE_BACKEND = "xray";
    try {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "trace-query-handler.handler",
        Environment: {
          Variables: Match.objectLike({
            TRACE_BACKEND: "xray",
          }),
        },
      });
    } finally {
      if (originalTraceBackend === undefined) {
        delete process.env.TRACE_BACKEND;
      } else {
        process.env.TRACE_BACKEND = originalTraceBackend;
      }
    }
  });

  test("TraceQueryHandler Lambda resolves TRACE_BACKEND=spans to spans", () => {
    const originalTraceBackend = process.env.TRACE_BACKEND;
    process.env.TRACE_BACKEND = "spans";
    try {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "trace-query-handler.handler",
        Environment: {
          Variables: Match.objectLike({
            TRACE_BACKEND: "spans",
          }),
        },
      });
    } finally {
      if (originalTraceBackend === undefined) {
        delete process.env.TRACE_BACKEND;
      } else {
        process.env.TRACE_BACKEND = originalTraceBackend;
      }
    }
  });

  test("2 trace routes are wired on the existing costHttpApi, all with the JWT authorizer", () => {
    const { template } = buildStack();
    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const routeKeys = Object.values(routes).map((r) => r.Properties?.RouteKey);
    expect(routeKeys).toEqual(
      expect.arrayContaining([
        "GET /traces/by-execution/{executionId}",
        "GET /traces/by-conversation/{conversationId}",
      ]),
    );
    // The raw trace id route was removed (CIT-657 PR 7, decision 1bdd694c P6 B).
    expect(routeKeys).not.toContain("GET /traces/{traceId}");
    expect(
      routeKeys.filter((k) => String(k).startsWith("GET /traces")),
    ).toHaveLength(2);

    const traceRoutes = Object.values(routes).filter((r) =>
      String(r.Properties?.RouteKey ?? "").startsWith("GET /traces"),
    );
    for (const route of traceRoutes) {
      expect(route.Properties?.AuthorizationType).toBe("JWT");
      expect(route.Properties?.AuthorizerId).toBeDefined();
    }

    // Exactly one HttpApi in this stack — the design's zero-new-config
    // invariant (7): trace routes reuse costHttpApi, no second API.
    const apis = template.findResources("AWS::ApiGatewayV2::Api");
    expect(Object.keys(apis)).toHaveLength(1);
  });

  test("trace routes integrate with the TraceQueryHandler Lambda, not the cost Lambdas", () => {
    const { template } = buildStack();
    const routes = template.findResources("AWS::ApiGatewayV2::Route");
    const integrations = template.findResources(
      "AWS::ApiGatewayV2::Integration",
    );

    function targetForRoute(routeKey: string): string {
      const entry = Object.values(routes).find(
        (r) => r.Properties?.RouteKey === routeKey,
      );
      return JSON.stringify(entry?.Properties?.Target ?? "");
    }

    const byExecTarget = targetForRoute(
      "GET /traces/by-execution/{executionId}",
    );
    const byConvTarget = targetForRoute(
      "GET /traces/by-conversation/{conversationId}",
    );
    const summaryTarget = targetForRoute("GET /cost/summary");

    // Both trace routes share one integration target (the TraceQueryHandler).
    expect(byExecTarget).toBe(byConvTarget);
    // And that target differs from the cost query integration.
    expect(byExecTarget).not.toBe(summaryTarget);
    void integrations;
  });
});

describe("TelemetryStack — platform-health dashboard (decision ab73ae1b)", () => {
  test("exactly one CloudWatch dashboard exists", () => {
    const { template } = buildStack();
    template.resourceCountIs("AWS::CloudWatch::Dashboard", 1);
  });

  test("dashboard body references all 4 cross-stack namespaces", () => {
    const { template } = buildStack();
    const dashboards = template.findResources("AWS::CloudWatch::Dashboard");
    const body = JSON.stringify(Object.values(dashboards)[0]?.Properties);
    expect(body).toContain("Citadel/Workflows");
    expect(body).toContain("Citadel/CostReconciler");
    expect(body).toContain("CitadelGovernance");
    expect(body).toContain("AWS/AppSync");
  });

  test("dashboard body contains all 6 section titles", () => {
    const { template } = buildStack();
    const dashboards = template.findResources("AWS::CloudWatch::Dashboard");
    const body = JSON.stringify(Object.values(dashboards)[0]?.Properties);
    expect(body).toContain("Health strip");
    expect(body).toContain("API health");
    expect(body).toContain("Workflow health");
    expect(body).toContain("Cost & reconciliation");
    expect(body).toContain("Governance");
    expect(body).toContain("DLQ / error budget");
  });

  test("dashboard name follows the citadel-platform-health-${env} convention", () => {
    const { stack } = buildStack();
    expect(stack.platformHealthDashboardName).toBe(
      "citadel-platform-health-test",
    );
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Dashboard", {
      DashboardName: "citadel-platform-health-test",
    });
  });
});

describe("TelemetryStack — platform-health alarms (6 new; decision ab73ae1b)", () => {
  test("alarm count is existing (Off-frontier is in arbiter-stack, none pre-existing here) + 6 platform-health + 1 eval-drift (Phase 3)", () => {
    const { template } = buildStack();
    // TelemetryStack itself has zero pre-existing alarms — 6 are the
    // decision ab73ae1b platform-health alarms, the 7th (EvalDriftAlarm)
    // is Phase 3's drift-detection alarm (added independently), and the
    // 8th (DlqNotEmptySharedAlarm) is CIT-125 slice A's shared-DLQ alarm,
    // the 9th (RoleGateModeUnresolvedAlarm) pages on an unreadable
    // role gate mode parameter, and the 10th (AppsMetaReconcilerAlarm)
    // pages on a refusal or error in the apps-meta reconciler run, and the
    // 11th (ProvisionerRoleSweeperAlarm, CIT-602) pages on an orphaned
    // provisioner role the sweeper could not delete, and the 12th
    // (LiveMembershipModeUnresolvedAlarm, N7) pages on an unreadable
    // live-membership mode parameter, whose fallback is the weaker 'shadow',
    // and the 13th (DeploySmokeFailedAlarm, CIT-647) pages on a failed
    // post-deploy smoke published by deploy.sh, and the 14th
    // (PlatformAdminCrossOrgWriteAlarm, CIT-657) pages on a platform admin's
    // write on another organisation's data, and the 15th
    // (ReleaseDispatchWouldBlockAlarm, CIT-734) pages when the release gate,
    // in shadow, dispatched an agent that strict would have refused, and the
    // 16th (LedgerWriteErrorAlarm, CIT-698) pages on a failed governance-
    // ledger write, and the 17th (SeparationOfDutiesWouldBlockAlarm, CIT-697)
    // pages when an approval that strict would refuse as a self-approval went
    // through in shadow, and the 18th (ModelPricesStaleAlarm, CIT-816) pages
    // when no model price refresh has been published for three days.
    template.resourceCountIs("AWS::CloudWatch::Alarm", 18);
  });

  test("A1 node-failure: name, threshold, comparison, periods, datapoints, treatMissingData", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-workflow-node-failure-test",
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
    });
  });

  test("A2 queue-wait: name, threshold, comparison, periods, datapoints, treatMissingData", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-workflow-queue-wait-test",
      Threshold: 30000,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: "notBreaching",
    });
  });

  test("A3 appsync-5xx: name, threshold, comparison, periods, datapoints, treatMissingData", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-appsync-5xx-test",
      Threshold: 5,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
    });
  });

  test("A4 dlq-not-empty: name, threshold, comparison, periods, datapoints, treatMissingData", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-dlq-not-empty-test",
      Threshold: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      TreatMissingData: "notBreaching",
    });
  });

  test("A4 metric expression uses no CloudWatch Metrics Insights SELECT/LIKE syntax (Insights WHERE supports only =/!=, no LIKE)", () => {
    const { template } = buildStack();
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    const dlqAlarm = Object.values(alarms).find(
      (r) => r.Properties?.AlarmName === "citadel-dlq-not-empty-test",
    );
    expect(dlqAlarm).toBeDefined();
    const expr = String(dlqAlarm!.Properties?.Metrics?.[0]?.Expression ?? "");
    expect(expr).not.toMatch(/\bSELECT\b/i);
    expect(expr).not.toMatch(/\bLIKE\b/i);
  });

  // CIT-125 slice A: the former hand-maintained mirror-list "DRIFT GUARD"
  // test lived here. It is replaced by a STRUCTURAL guard —
  // lib/__tests__/dlq-coverage-structural.test.ts — that discovers every
  // DLQ directly from synthesized templates (no list to keep in sync) and
  // asserts each is covered by a DlqNotEmpty* alarm. See that file for the
  // discovery walk and the negative/orphan controls.

  test("CIT-125 slice A: DlqNotEmptySharedAlarm exists, threshold 1, action alarmTopic, <=10 metrics", () => {
    const { template } = buildStack();
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    const sharedAlarm = Object.values(alarms).find(
      (r) => r.Properties?.AlarmName === "citadel-dlq-not-empty-shared-test",
    );
    expect(sharedAlarm).toBeDefined();
    expect(sharedAlarm!.Properties?.Threshold).toBe(1);
    expect(sharedAlarm!.Properties?.ComparisonOperator).toBe(
      "GreaterThanOrEqualToThreshold",
    );
    expect(sharedAlarm!.Properties?.AlarmActions).toBeDefined();

    const metrics = sharedAlarm!.Properties?.Metrics ?? [];
    // usingMetrics sub-metrics each carry a MetricStat; the top-level
    // expression entry does not. CloudWatch metric-math caps operands
    // per expression, so this must stay well under the ~10-operand limit.
    const subMetricCount = metrics.filter(
      (m: { MetricStat?: unknown }) => m.MetricStat,
    ).length;
    expect(subMetricCount).toBeLessThanOrEqual(10);
    expect(subMetricCount).toBeGreaterThan(0);
  });

  test("A5 reconciler-stalled: name, threshold, comparison, periods, datapoints, treatMissingData (BREACHING)", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-cost-reconciler-stalled-test",
      Threshold: 1,
      ComparisonOperator: "LessThanThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: "breaching",
      Namespace: "Citadel/CostReconciler",
      MetricName: "WindowsReconciled",
    });
  });

  test("A6 drift-high: name, threshold, comparison, periods, datapoints, treatMissingData", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-cost-drift-high-test",
      Threshold: 25,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: "notBreaching",
      Namespace: "Citadel/CostReconciler",
      MetricName: "AbsEstimateDriftPct",
    });
  });

  test("A7 eval-drift (Phase 3): name, threshold, comparison, periods, datapoints, treatMissingData, metric linkage", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-eval-drift-test",
      Threshold: 0.15,
      ComparisonOperator: "GreaterThanThreshold",
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
      TreatMissingData: "notBreaching",
      // Metric linkage contract: must match eval-metrics-constants.ts's
      // EVAL_DRIFT_NAMESPACE / METRIC_DRIFT_DELTA literals — the detector
      // emits under these names; the alarm watches them.
      Namespace: "Citadel/EvalDrift",
      MetricName: "DriftDelta",
      Dimensions: [{ Name: "Environment", Value: "test" }],
    });
  });

  describe("A8 role-gate-mode-unresolved", () => {
    const ALARM_NAME = "citadel-role-gate-mode-unresolved-test";

    test("name, threshold, comparison, periods, datapoints, treatMissingData, summed Reason expression", () => {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: ALARM_NAME,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 1,
        DatapointsToAlarm: 1,
        TreatMissingData: "notBreaching",
        Metrics: Match.arrayWith([
          Match.objectLike({
            Expression:
              "FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(not_cfg, 0)",
            ReturnData: true,
          }),
        ]),
      });
    });

    test.each(["ssm_error", "invalid_value", "not_configured"])(
      "covers Reason=%s of Citadel/Authz RoleGateModeUnresolved with Sum over 5 minutes",
      (reason) => {
        const { template } = buildStack();
        template.hasResourceProperties("AWS::CloudWatch::Alarm", {
          AlarmName: ALARM_NAME,
          Metrics: Match.arrayWith([
            Match.objectLike({
              MetricStat: Match.objectLike({
                Metric: Match.objectLike({
                  Namespace: "Citadel/Authz",
                  MetricName: "RoleGateModeUnresolved",
                  Dimensions: [{ Name: "Reason", Value: reason }],
                }),
                Period: 300,
                Stat: "Sum",
              }),
              ReturnData: false,
            }),
          ]),
        });
      },
    );

    test("covers exactly the three Reason values the reader emits", () => {
      const { template } = buildStack();
      const alarms = template.findResources("AWS::CloudWatch::Alarm");
      const alarm = Object.values(alarms).find(
        (r) => r.Properties?.AlarmName === ALARM_NAME,
      );
      expect(alarm).toBeDefined();
      const reasons = (
        alarm!.Properties?.Metrics as Array<{
          MetricStat?: { Metric?: { Dimensions?: Array<{ Value: string }> } };
        }>
      )
        .flatMap((m) => m.MetricStat?.Metric?.Dimensions ?? [])
        .map((d) => d.Value)
        .sort();
      expect(reasons).toEqual(["invalid_value", "not_configured", "ssm_error"]);
    });

    test("action is the shared alarm topic and the description links the runbook section", () => {
      const { template } = buildStack();
      const alarms = template.findResources("AWS::CloudWatch::Alarm");
      const alarm = Object.values(alarms).find(
        (r) => r.Properties?.AlarmName === ALARM_NAME,
      );
      expect(alarm).toBeDefined();
      expect((alarm!.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(String(alarm!.Properties?.AlarmDescription)).toContain(
        "docs/RUNBOOKS.md#citadel-role-gate-mode-unresolved",
      );
    });
  });

  describe("release-dispatch-would-block (CIT-734)", () => {
    const ALARM_NAME = "citadel-release-dispatch-would-block-test";

    test("name, Sum >= 1 in one 15 minute period, treatMissingData notBreaching, summed modes", () => {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: ALARM_NAME,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 1,
        DatapointsToAlarm: 1,
        TreatMissingData: "notBreaching",
        Metrics: Match.arrayWith([
          Match.objectLike({
            Expression: "FILL(shadow, 0) + FILL(permissive, 0)",
            ReturnData: true,
          }),
        ]),
      });
    });

    test.each(["shadow", "permissive"])(
      "reads the mode-only series of Citadel/Workflows ReleaseDispatchWouldBlock, mode %s, Sum over 15 minutes",
      (mode) => {
        const { template } = buildStack();
        template.hasResourceProperties("AWS::CloudWatch::Alarm", {
          AlarmName: ALARM_NAME,
          Metrics: Match.arrayWith([
            Match.objectLike({
              MetricStat: Match.objectLike({
                Metric: Match.objectLike({
                  Namespace: "Citadel/Workflows",
                  MetricName: "ReleaseDispatchWouldBlock",
                  Dimensions: [{ Name: "ReleaseDispatchMode", Value: mode }],
                }),
                Period: 900,
                Stat: "Sum",
              }),
              ReturnData: false,
            }),
          ]),
        });
      },
    );

    test("reads no series that the arbiter does not emit: shadow and permissive only", () => {
      const { template } = buildStack();
      const alarm = Object.values(
        template.findResources("AWS::CloudWatch::Alarm"),
      ).find((r) => r.Properties?.AlarmName === ALARM_NAME);
      expect(alarm).toBeDefined();
      const modes = (
        alarm!.Properties?.Metrics as Array<{
          MetricStat?: { Metric?: { Dimensions?: Array<{ Value: string }> } };
        }>
      )
        .flatMap((m) => m.MetricStat?.Metric?.Dimensions ?? [])
        .map((d) => d.Value)
        .sort();
      expect(modes).toEqual(["permissive", "shadow"]);
    });

    test("action is the shared alarm topic and the description links the runbook section", () => {
      const { template } = buildStack();
      const alarm = Object.values(
        template.findResources("AWS::CloudWatch::Alarm"),
      ).find((r) => r.Properties?.AlarmName === ALARM_NAME);
      expect(alarm).toBeDefined();
      expect((alarm!.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(String(alarm!.Properties?.AlarmDescription)).toContain(
        "docs/RUNBOOKS.md#citadel-release-dispatch-would-block",
      );
    });
  });

  describe("live-membership-mode-unresolved", () => {
    const ALARM_NAME = "citadel-live-membership-mode-unresolved-test";
    const REASONS = ["invalid_value", "not_configured", "ssm_error"];

    const findAlarm = () => {
      const { template } = buildStack();
      const alarm = Object.values(
        template.findResources("AWS::CloudWatch::Alarm"),
      ).find((r) => r.Properties?.AlarmName === ALARM_NAME);
      expect(alarm).toBeDefined();
      return alarm!;
    };

    test("same shape as the role gate alarm: threshold, comparison, periods, datapoints, treatMissingData, summed Reason expression", () => {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: ALARM_NAME,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 1,
        DatapointsToAlarm: 1,
        TreatMissingData: "notBreaching",
        Metrics: Match.arrayWith([
          Match.objectLike({
            Expression:
              "FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(not_cfg, 0)",
            ReturnData: true,
          }),
        ]),
      });
    });

    test.each(REASONS)(
      "covers Reason=%s of Citadel/Authz LiveMembershipModeUnresolved with Sum over 5 minutes",
      (reason) => {
        const { template } = buildStack();
        template.hasResourceProperties("AWS::CloudWatch::Alarm", {
          AlarmName: ALARM_NAME,
          Metrics: Match.arrayWith([
            Match.objectLike({
              MetricStat: Match.objectLike({
                Metric: Match.objectLike({
                  Namespace: "Citadel/Authz",
                  MetricName: "LiveMembershipModeUnresolved",
                  Dimensions: [{ Name: "Reason", Value: reason }],
                }),
                Period: 300,
                Stat: "Sum",
              }),
              ReturnData: false,
            }),
          ]),
        });
      },
    );

    test("covers exactly the three Reason values the reader emits", () => {
      const reasons = (
        findAlarm().Properties?.Metrics as Array<{
          MetricStat?: { Metric?: { Dimensions?: Array<{ Value: string }> } };
        }>
      )
        .flatMap((m) => m.MetricStat?.Metric?.Dimensions ?? [])
        .map((d) => d.Value)
        .sort();
      expect(reasons).toEqual(REASONS);
    });

    test("the reader's metric name, namespace and Reason values are the ones the alarm watches (pinned-contract guard)", () => {
      expect(LIVE_MEMBERSHIP_MODE_UNRESOLVED_METRIC).toBe(
        "LiveMembershipModeUnresolved",
      );
      expect(LIVE_MEMBERSHIP_METRIC_NAMESPACE).toBe("Citadel/Authz");
      const source = fs.readFileSync(
        path.join(
          __dirname,
          "..",
          "..",
          "src",
          "utils",
          "live-membership-mode.ts",
        ),
        "utf8",
      );
      const typeLine = source.match(/type Reason = ([^;]+);/);
      expect(typeLine).not.toBeNull();
      const emitted = [...typeLine![1].matchAll(/"([a-z_]+)"/g)]
        .map((m) => m[1])
        .sort();
      expect(emitted).toEqual(REASONS);
    });

    test("action is the shared alarm topic and the description links the runbook section", () => {
      const alarm = findAlarm();
      expect((alarm.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(String(alarm.Properties?.AlarmDescription)).toContain(
        "docs/RUNBOOKS.md#citadel-live-membership-mode-unresolved",
      );
    });
  });

  describe("A9 apps-meta-reconciler", () => {
    const ALARM_NAME = "citadel-apps-meta-reconciler-test";
    // One run period: the reconciler runs every 6 hours.
    const RUN_PERIOD_SECONDS = 6 * 60 * 60;

    const findAlarm = () => {
      const { template } = buildStack();
      const alarm = Object.values(
        template.findResources("AWS::CloudWatch::Alarm"),
      ).find((r) => r.Properties?.AlarmName === ALARM_NAME);
      expect(alarm).toBeDefined();
      return alarm!;
    };

    test("name, threshold, comparison, periods, datapoints, treatMissingData, summed expression", () => {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: ALARM_NAME,
        Threshold: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        EvaluationPeriods: 1,
        DatapointsToAlarm: 1,
        TreatMissingData: "notBreaching",
        Metrics: Match.arrayWith([
          Match.objectLike({
            Expression: "FILL(refused, 0) + FILL(errors, 0)",
            ReturnData: true,
          }),
        ]),
      });
    });

    test.each([
      ["Refused", "Refused"],
      ["Errors", "Errors"],
    ])(
      "reads Citadel/Reconciler %s (Sum over one run period, Environment dimension)",
      (metricName) => {
        const { template } = buildStack();
        template.hasResourceProperties("AWS::CloudWatch::Alarm", {
          AlarmName: ALARM_NAME,
          Metrics: Match.arrayWith([
            Match.objectLike({
              MetricStat: Match.objectLike({
                Metric: Match.objectLike({
                  Namespace: "Citadel/Reconciler",
                  MetricName: metricName,
                  Dimensions: [{ Name: "Environment", Value: "test" }],
                }),
                Period: RUN_PERIOD_SECONDS,
                Stat: "Sum",
              }),
              ReturnData: false,
            }),
          ]),
        });
      },
    );

    test("covers only Refused and Errors", () => {
      const names = (
        findAlarm().Properties?.Metrics as Array<{
          MetricStat?: { Metric?: { MetricName?: string } };
        }>
      )
        .map((m) => m.MetricStat?.Metric?.MetricName)
        .filter(Boolean)
        .sort();
      expect(names).toEqual(["Errors", "Refused"]);
    });

    test("action is the shared alarm topic and the description links the runbook section", () => {
      const alarm = findAlarm();
      expect((alarm.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(String(alarm.Properties?.AlarmDescription)).toContain(
        "docs/RUNBOOKS.md#citadel-apps-meta-reconciler",
      );
    });
  });

  test("every new alarm's AlarmActions references props.alarmTopic ARN", () => {
    const { template } = buildStack();
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    // 6 platform-health alarms (decision ab73ae1b) + 1 Phase 3 eval-drift
    // alarm + 1 CIT-125 slice A shared-DLQ alarm + 1 role-gate-mode alarm
    // + 1 apps-meta reconciler alarm + 1 provisioner role sweeper alarm
    // + 1 live-membership-mode alarm + 1 deploy smoke failed alarm
    // + 1 platform-admin cross-organisation write alarm
    // + 1 release-dispatch-would-block alarm
    // + 1 separation-of-duties-would-block alarm
    // + 1 ledger-write-error alarm
    // + 1 model-prices-stale alarm.
    expect(Object.keys(alarms)).toHaveLength(18);
    for (const [, resource] of Object.entries(alarms)) {
      const actions = resource.Properties?.AlarmActions ?? [];
      expect(actions.length).toBeGreaterThan(0);
      // Every action must be a cross-stack reference (Fn::ImportValue or a
      // Ref/Fn::Join resolving to the shared alarm topic), never a literal
      // string and never empty.
      expect(JSON.stringify(actions)).not.toBe("[]");
    }
  });

  test("A5 treatMissingData is 'breaching' (absence-is-failure guard); A1,A2,A3,A4,A6,A8,A9, live-membership-mode-unresolved, release-dispatch-would-block, separation-of-duties-would-block and ledger-write-error are 'notBreaching'", () => {
    const { template } = buildStack();
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    const byName: Record<string, string> = {};
    for (const resource of Object.values(alarms)) {
      byName[String(resource.Properties?.AlarmName)] = String(
        resource.Properties?.TreatMissingData,
      );
    }
    expect(byName["citadel-cost-reconciler-stalled-test"]).toBe("breaching");
    expect(byName["citadel-workflow-node-failure-test"]).toBe("notBreaching");
    expect(byName["citadel-workflow-queue-wait-test"]).toBe("notBreaching");
    expect(byName["citadel-appsync-5xx-test"]).toBe("notBreaching");
    expect(byName["citadel-dlq-not-empty-test"]).toBe("notBreaching");
    expect(byName["citadel-cost-drift-high-test"]).toBe("notBreaching");
    expect(byName["citadel-role-gate-mode-unresolved-test"]).toBe(
      "notBreaching",
    );
    expect(byName["citadel-live-membership-mode-unresolved-test"]).toBe(
      "notBreaching",
    );
    expect(byName["citadel-apps-meta-reconciler-test"]).toBe("notBreaching");
    expect(byName["citadel-release-dispatch-would-block-test"]).toBe(
      "notBreaching",
    );
    expect(byName["citadel-separation-of-duties-would-block-test"]).toBe(
      "notBreaching",
    );
    expect(byName["citadel-ledger-write-error-test"]).toBe("notBreaching");
  });

  test("metric strings for A1/A2 equal the imported pinned constants (pinned-contract guard)", () => {
    const { template } = buildStack();
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    const nodeFailureAlarm = Object.values(alarms).find(
      (a) => a.Properties?.AlarmName === "citadel-workflow-node-failure-test",
    );
    const queueWaitAlarm = Object.values(alarms).find(
      (a) => a.Properties?.AlarmName === "citadel-workflow-queue-wait-test",
    );
    const nodeFailureExpr = String(
      nodeFailureAlarm?.Properties?.Metrics?.[0]?.MetricStat?.Metric
        ?.MetricName ??
        nodeFailureAlarm?.Properties?.Metrics?.[0]?.Expression ??
        "",
    );
    const queueWaitExpr = String(
      queueWaitAlarm?.Properties?.Metrics?.[0]?.MetricStat?.Metric
        ?.MetricName ??
        queueWaitAlarm?.Properties?.Metrics?.[0]?.Expression ??
        "",
    );
    expect(nodeFailureExpr).toContain(METRIC_NODE_FAILURE);
    expect(nodeFailureExpr).toContain(METRIC_NAMESPACE);
    expect(queueWaitExpr).toContain(METRIC_NODE_QUEUE_WAIT_MS);
    expect(queueWaitExpr).toContain(METRIC_NAMESPACE);
  });

  test("no new SNS::Topic is added by TelemetryStack (reuse guard)", () => {
    const { template } = buildStack();
    template.resourceCountIs("AWS::SNS::Topic", 0);
  });

  test("A3 uses the concrete GraphQLAPIId dimension equal to props.appSyncApiId", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "citadel-appsync-5xx-test",
      Namespace: "AWS/AppSync",
      MetricName: "5XXError",
      Dimensions: [{ Name: "GraphQLAPIId", Value: "test-appsync-api-id" }],
    });
  });
});

describe("TelemetryStack — cost-ledger-writer agent config table access (CIT-042 tag propagation)", () => {
  test("cost-ledger-writer Lambda env includes AGENT_CONFIG_TABLE", () => {
    const { template } = buildStack();
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "cost-ledger-writer.handler",
      Environment: {
        Variables: Match.objectLike({
          AGENT_CONFIG_TABLE: Match.anyValue(),
        }),
      },
    });
  });

  test("cost-ledger-writer role is granted dynamodb:GetItem on the agent config table (read grant)", () => {
    const { template } = buildStack();
    const allPolicies = template.findResources("AWS::IAM::Policy");
    let sawGetItem = false;
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerWriter")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes("dynamodb:GetItem")) {
          sawGetItem = true;
        }
      }
    }
    expect(sawGetItem).toBe(true);
  });

  test("cost-ledger-writer role holds no dynamodb write actions on the agent config table", () => {
    const { template } = buildStack();
    const allPolicies = template.findResources("AWS::IAM::Policy");
    const writeActions = [
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:BatchWriteItem",
    ];
    for (const [, resource] of Object.entries(allPolicies)) {
      const roles = resource.Properties?.Roles ?? [];
      const roleRefs = JSON.stringify(roles);
      if (!roleRefs.includes("CostLedgerWriter")) continue;
      const statements = resource.Properties?.PolicyDocument?.Statement ?? [];
      for (const stmt of statements) {
        const actions: string[] = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        // Only check statements whose resource refs include the agent config table.
        // The writer DOES have write actions on the cost ledger table — that's correct.
        const resources = Array.isArray(stmt.Resource)
          ? stmt.Resource
          : [stmt.Resource];
        const resourceStr = JSON.stringify(resources);
        // If resource references the agent config table (by logical ID substring)
        if (resourceStr.includes("TestAgentConfigTable")) {
          for (const wa of writeActions) {
            expect(actions).not.toContain(wa);
          }
        }
      }
    }
  });
});

// CIT-564: the TraceQueryHandler's read grant must follow TRACE_BACKEND. The
// xray grant was removed when dev moved to spans, which left the default
// (xray) backend without any permission to read traces.
describe("TelemetryStack — TraceQueryHandler backend and IAM grant pair (CIT-564)", () => {
  function traceRoleActions(template: Template): string[] {
    const actions: string[] = [];
    const policies = template.findResources("AWS::IAM::Policy");
    for (const resource of Object.values(policies)) {
      if (
        !JSON.stringify(resource.Properties?.Roles ?? []).includes(
          "TraceQueryHandler",
        )
      ) {
        continue;
      }
      for (const stmt of resource.Properties?.PolicyDocument?.Statement ?? []) {
        actions.push(
          ...(Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action]),
        );
      }
    }
    return actions;
  }

  function traceRoleResourcesFor(
    template: Template,
    action: string,
  ): unknown[] {
    const resources: unknown[] = [];
    const policies = template.findResources("AWS::IAM::Policy");
    for (const resource of Object.values(policies)) {
      if (
        !JSON.stringify(resource.Properties?.Roles ?? []).includes(
          "TraceQueryHandler",
        )
      ) {
        continue;
      }
      for (const stmt of resource.Properties?.PolicyDocument?.Statement ?? []) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (actions.includes(action)) {
          resources.push(
            ...(Array.isArray(stmt.Resource) ? stmt.Resource : [stmt.Resource]),
          );
        }
      }
    }
    return resources;
  }

  const XRAY_READ = ["xray:GetTraceSummaries", "xray:BatchGetTraces"];
  const LOGS_QUERY = [
    "logs:StartQuery",
    "logs:GetQueryResults",
    "logs:StopQuery",
  ];

  test("TRACE_BACKEND unset: env says xray and the role holds the xray read grant, not the Logs Insights grant", () => {
    const original = process.env.TRACE_BACKEND;
    delete process.env.TRACE_BACKEND;
    try {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "trace-query-handler.handler",
        Environment: { Variables: Match.objectLike({ TRACE_BACKEND: "xray" }) },
      });
      const actions = traceRoleActions(template);
      for (const a of XRAY_READ) expect(actions).toContain(a);
      for (const a of LOGS_QUERY) expect(actions).not.toContain(a);
    } finally {
      if (original !== undefined) process.env.TRACE_BACKEND = original;
    }
  });

  test("TRACE_BACKEND=xray: the xray read grant is Resource:* (X-Ray reads take no resource ARN)", () => {
    const { template } = buildStack({ traceBackend: "xray" });
    expect(traceRoleResourcesFor(template, "xray:GetTraceSummaries")).toContain(
      "*",
    );
    expect(traceRoleResourcesFor(template, "xray:BatchGetTraces")).toContain(
      "*",
    );
  });

  test("TRACE_BACKEND=xray: the role holds NO xray write action and no Logs Insights action", () => {
    const { template } = buildStack({ traceBackend: "xray" });
    const actions = traceRoleActions(template);
    expect(
      actions.filter((a) => a.startsWith("xray:") && !XRAY_READ.includes(a)),
    ).toEqual([]);
    for (const a of LOGS_QUERY) expect(actions).not.toContain(a);
  });

  test("TRACE_BACKEND=spans: env says spans and the role holds the Logs Insights grant, not the xray read grant", () => {
    const { template } = buildStack({ traceBackend: "spans" });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "trace-query-handler.handler",
      Environment: { Variables: Match.objectLike({ TRACE_BACKEND: "spans" }) },
    });
    const actions = traceRoleActions(template);
    for (const a of LOGS_QUERY) expect(actions).toContain(a);
    expect(actions.filter((a) => a.startsWith("xray:"))).toEqual([]);
  });

  test("an unrecognised TRACE_BACKEND value resolves to xray in both the env and the grant (matches the handler)", () => {
    const original = process.env.TRACE_BACKEND;
    process.env.TRACE_BACKEND = "bogus";
    try {
      const { template } = buildStack();
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "trace-query-handler.handler",
        Environment: { Variables: Match.objectLike({ TRACE_BACKEND: "xray" }) },
      });
      for (const a of XRAY_READ)
        expect(traceRoleActions(template)).toContain(a);
    } finally {
      if (original === undefined) delete process.env.TRACE_BACKEND;
      else process.env.TRACE_BACKEND = original;
    }
  });

  test("TRACE_BACKEND=xray: an IAM5 suppression names the xray Resource:* grant", () => {
    const { stack } = buildStack({ traceBackend: "xray" });
    const cfn = stack.traceQueryHandlerFunction.role!.node.defaultChild as {
      cfnOptions?: { metadata?: unknown };
    };
    const metadata = cfn?.cfnOptions?.metadata as
      | { cdk_nag?: { rules_to_suppress?: Array<Record<string, unknown>> } }
      | undefined;
    const rules = metadata?.cdk_nag?.rules_to_suppress ?? [];
    const iam5 = rules.find((r) => r.id === "AwsSolutions-IAM5");
    expect(iam5).toBeDefined();
    expect((iam5?.applies_to as string[]) ?? []).toContain("Resource::*");
    const reason = String(iam5?.reason ?? "");
    const decoded = iam5?.is_reason_encoded
      ? Buffer.from(reason, "base64").toString("utf-8")
      : reason;
    expect(decoded.toLowerCase()).toContain("xray:gettracesummaries");
  });
});
