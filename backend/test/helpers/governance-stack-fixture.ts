/**
 * Shared fixture: a GovernanceStack on a minimal BackendStack stand-in, for any
 * environment name. Copied from governance-stack-promotion-policy.test.ts's
 * scaffold so a test can vary `environment` and CDK context without repeating
 * the 150 lines of mock tables.
 */
import * as cdk from "aws-cdk-lib";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { GovernanceStack } from "../../lib/governance-stack";

function mockTable(
  scope: cdk.Stack,
  id: string,
  tableName: string,
): dynamodb.Table {
  return new dynamodb.Table(scope, id, {
    tableName,
    partitionKey: { name: `${id}Id`, type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
}

export function buildGovernanceStack(opts: {
  environment: string;
  context?: Record<string, unknown>;
}): { stack: GovernanceStack; app: cdk.App } {
  const app = new cdk.App({ context: opts.context ?? {} });
  const backendStack = new cdk.Stack(app, "MockBackendStackGovernanceFixture", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });

  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../../src/schema/schema.graphql"),
    ),
  });

  const accessLogsBucket = new Bucket(backendStack, "AccessLogsBucket", {
    bucketName: "citadel-access-logs-test",
  });

  const adrsTable = mockTable(backendStack, "Adrs", "citadel-adrs-test");
  const adrReopenAttemptsTable = mockTable(
    backendStack,
    "AdrReopenAttempts",
    "citadel-adr-reopen-attempts-test",
  );
  const executionSpecificationsTable = mockTable(
    backendStack,
    "ExecutionSpecifications",
    "citadel-execution-specifications-test",
  );
  const interrogationRoundsTable = mockTable(
    backendStack,
    "InterrogationRounds",
    "citadel-interrogation-rounds-test",
  );
  const agentDesignAssessmentsTable = mockTable(
    backendStack,
    "AgentDesignAssessments",
    "citadel-agent-design-assessments-test",
  );
  const programReviewsTable = mockTable(
    backendStack,
    "ProgramReviews",
    "citadel-program-reviews-test",
  );
  const projectsTable = mockTable(
    backendStack,
    "Projects",
    "citadel-projects-test",
  );
  const evalSuitesTable = mockTable(
    backendStack,
    "EvalSuites",
    "citadel-eval-suites-test",
  );
  const evalCasesTable = mockTable(
    backendStack,
    "EvalCases",
    "citadel-eval-cases-test",
  );
  const evalRunsTable = mockTable(
    backendStack,
    "EvalRuns",
    "citadel-eval-runs-test",
  );
  const evalRunCaseResultsTable = mockTable(
    backendStack,
    "EvalRunCaseResults",
    "citadel-eval-run-case-results-test",
  );
  const evalBaselinesTable = mockTable(
    backendStack,
    "EvalBaselines",
    "citadel-eval-baselines-test",
  );
  const evalComparisonsTable = mockTable(
    backendStack,
    "EvalComparisons",
    "citadel-eval-comparisons-test",
  );
  const evalComparisonConfigTable = mockTable(
    backendStack,
    "EvalComparisonConfig",
    "citadel-eval-comparison-config-test",
  );
  const executionsTable = mockTable(
    backendStack,
    "Executions",
    "citadel-executions-test",
  );
  const conversationsTable = mockTable(
    backendStack,
    "Conversations",
    "citadel-conversations-test",
  );

  const agentReleasesTable = new dynamodb.Table(
    backendStack,
    "AgentReleasesTable",
    {
      tableName: "citadel-agent-releases-test",
      partitionKey: { name: "releaseId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  agentReleasesTable.addGlobalSecondaryIndex({
    indexName: "org-index",
    partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "createdAt", type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });
  const agentReleaseWriterRole = new iam.Role(
    backendStack,
    "AgentReleaseWriterRole",
    { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") },
  );
  agentReleaseWriterRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:Query"],
      resources: [
        agentReleasesTable.tableArn,
        `${agentReleasesTable.tableArn}/index/*`,
      ],
    }),
  );

  const environmentReleasePointersTable = new dynamodb.Table(
    backendStack,
    "EnvironmentReleasePointersTable",
    {
      tableName: "citadel-environment-release-pointers-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      sortKey: {
        name: "agentTargetId_environment",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const environmentReleasePointerWriterRole = new iam.Role(
    backendStack,
    "EnvironmentReleasePointerWriterRole",
    { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") },
  );
  environmentReleasePointerWriterRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:PutItem", "dynamodb:GetItem", "dynamodb:Query"],
      resources: [
        environmentReleasePointersTable.tableArn,
        `${environmentReleasePointersTable.tableArn}/index/*`,
      ],
    }),
  );

  // Decision ada70113 — the table + two IAM floors under test. Mirrors
  // backend-stack.ts's real construction: a dedicated writer role for
  // the admin resolver (GetItem+PutItem), plus an ADDITIONAL scoped
  // GetItem-only statement on the EXISTING pointer-writer role above
  // (the promotion gate's read path).
  const promotionPolicyConfigTable = new dynamodb.Table(
    backendStack,
    "PromotionPolicyConfigTable",
    {
      tableName: "citadel-promotion-policy-config-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const promotionPolicyConfigWriterRole = new iam.Role(
    backendStack,
    "PromotionPolicyConfigWriterRole",
    { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") },
  );
  promotionPolicyConfigWriterRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:GetItem", "dynamodb:PutItem"],
      resources: [promotionPolicyConfigTable.tableArn],
    }),
  );
  environmentReleasePointerWriterRole.addToPolicy(
    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["dynamodb:GetItem"],
      resources: [promotionPolicyConfigTable.tableArn],
    }),
  );

  const alarmTopic = new sns.Topic(backendStack, "AlarmTopic", {
    topicName: "citadel-alarms-governance-fixture",
  });

  const stack = new GovernanceStack(
    app,
    `TestGovernanceStack-${opts.environment}`,
    {
      env: { account: "123456789012", region: "us-east-1" },
      environment: opts.environment,
      appSyncApi,
      agentEventBus,
      accessLogsBucket,
      alarmTopic,
      adrsTable,
      adrReopenAttemptsTable,
      executionSpecificationsTable,
      interrogationRoundsTable,
      agentDesignAssessmentsTable,
      programReviewsTable,
      projectsTable,
      evalSuitesTable,
      evalCasesTable,
      evalRunsTable,
      evalRunCaseResultsTable,
      evalBaselinesTable,
      evalComparisonsTable,
      evalComparisonConfigTable,
      executionsTable,
      conversationsTable,
      agentReleasesTable,
      agentReleaseWriterRole,
      environmentReleasePointersTable,
      environmentReleasePointerWriterRole,
      promotionPolicyConfigTable,
      // CIT-216: release-resolver owner-org membership lookup.
      userOrgMembershipTable: mockTable(
        backendStack,
        "UserOrgMembership",
        "citadel-user-org-membership-test",
      ),
      agentConfigTable: mockTable(
        backendStack,
        "AgentConfig",
        "citadel-agents-test",
      ),
      promotionPolicyConfigWriterRole,
    },
  );

  return { stack, app };
}
