/**
 * Builds a TelemetryStack with every collaborator stubbed, for a chosen
 * environment name. Used by the per-environment alarm threshold tests
 * (CIT-565); a parametrised copy of createTestStack in
 * test/telemetry-stack.test.ts, which keeps its own because it predates this
 * helper and is not under the lint gate's zero-warning rule.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as sns from "aws-cdk-lib/aws-sns";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as path from "path";
import * as fs from "fs";
import { TelemetryStack } from "../../lib/telemetry-stack";

// Ensure asset directories exist for CDK synthesis
const assetDirs = [path.resolve(__dirname, "../../dist/lambda")];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export function createTelemetryTestStack(environment = "test"): {
  stack: TelemetryStack;
  template: Template;
} {
  const app = new cdk.App();

  const helperStack = new cdk.Stack(app, "HelperStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const agentEventBus = new events.EventBus(helperStack, "EventBus", {
    eventBusName: "citadel-agents-test",
  });

  const modelCatalogTable = new dynamodb.Table(
    helperStack,
    "ModelCatalogTable",
    {
      tableName: "citadel-model-catalog-test",
      partitionKey: { name: "modelKey", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const userPool = new cognito.UserPool(helperStack, "UserPool");

  const executionsTable = new dynamodb.Table(helperStack, "ExecutionsTable", {
    tableName: "citadel-executions-test",
    partitionKey: { name: "executionId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const conversationsTable = new dynamodb.Table(
    helperStack,
    "ConversationsTable",
    {
      tableName: "citadel-conversations-test",
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const projectsTable = new dynamodb.Table(helperStack, "ProjectsTable", {
    tableName: "citadel-projects-test",
    partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const workflowsTable = new dynamodb.Table(helperStack, "WorkflowsTable", {
    tableName: "citadel-workflows-test",
    partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const agentConfigTable = new dynamodb.Table(helperStack, "AgentConfigTable", {
    tableName: "citadel-agents-test",
    partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const executionSpecificationsTable = new dynamodb.Table(
    helperStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const modelConfigTable = new dynamodb.Table(helperStack, "ModelConfigTable", {
    tableName: "citadel-model-config-test",
    partitionKey: { name: "scope", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const governanceLedgerTable = new dynamodb.Table(
    helperStack,
    "GovernanceLedgerTable",
    {
      tableName: "citadel-governance-ledger-test",
      partitionKey: { name: "findingId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  governanceLedgerTable.addGlobalSecondaryIndex({
    indexName: "workflow-index",
    partitionKey: { name: "workflowId", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "timestamp", type: dynamodb.AttributeType.NUMBER },
    projectionType: dynamodb.ProjectionType.ALL,
  });

  // CIT-103 Pass A: eval-run tables (from BackendStack in the real app).
  const evalCasesTable = new dynamodb.Table(helperStack, "EvalCasesTable", {
    tableName: "citadel-eval-cases-test",
    partitionKey: { name: "suiteId", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "caseId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const evalRunsTable = new dynamodb.Table(helperStack, "EvalRunsTable", {
    tableName: "citadel-eval-runs-test",
    partitionKey: { name: "evalRunId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const evalRunCaseResultsTable = new dynamodb.Table(
    helperStack,
    "EvalRunCaseResultsTable",
    {
      tableName: "citadel-eval-run-case-results-test",
      partitionKey: { name: "evalRunId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "caseId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  // Phase 2 (production sampling): admin-authored sampling config +
  // captured/scored production-sample tables, plus the shared idempotency
  // table (from BackendStack in the real app).
  const evalSamplingConfigTable = new dynamodb.Table(
    helperStack,
    "EvalSamplingConfigTable",
    {
      tableName: "citadel-eval-sampling-config-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const evalProdSamplesTable = new dynamodb.Table(
    helperStack,
    "EvalProdSamplesTable",
    {
      tableName: "citadel-eval-prod-samples-test",
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  evalProdSamplesTable.addGlobalSecondaryIndex({
    indexName: "AgentDimTimeIndex",
    partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
    sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
    projectionType: dynamodb.ProjectionType.ALL,
  });
  const idempotencyTable = new dynamodb.Table(helperStack, "IdempotencyTable", {
    tableName: "citadel-idempotency-test",
    partitionKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const stack = new TelemetryStack(app, "TestTelemetryStack", {
    environment,
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    modelCatalogTable,
    userPool,
    frontendOrigin: "https://app.example.com",
    bedrockInvocationLogGroupName: "/aws/bedrock/invocation-logs",
    executionsTable,
    conversationsTable,
    projectsTable,
    alarmTopic: new sns.Topic(helperStack, "TestAlarmTopic", {
      topicName: "citadel-alarms-test",
    }),
    appSyncApiId: "test-appsync-api-id",
    workflowsTable,
    agentConfigTable,
    executionSpecificationsTable,
    modelConfigTable,
    governanceLedgerTable,
    accessLogsBucket: new s3.Bucket(helperStack, "TestAccessLogsBucket", {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    }),
    commitSha: "test-commit-sha",
    evalCasesTable,
    evalRunsTable,
    evalRunCaseResultsTable,
    evalSamplingConfigTable,
    evalProdSamplesTable,
    idempotencyTable,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}
