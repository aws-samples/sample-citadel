import * as cdk from "aws-cdk-lib";
import * as apigatewayv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as apigatewayv2Authorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as apigatewayv2Integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { NagSuppressions } from "./nag-suppressions-compat";
import { resolveTraceBackend } from "./trace-backend";
import {
  METRIC_APPS_META_ERRORS,
  METRIC_APPS_META_REFUSED,
  METRIC_DEPLOY_SMOKE_FAILED,
  METRIC_LEDGER_WRITE_ERROR,
  METRIC_NAMESPACE_AUTHZ,
  METRIC_NAMESPACE_DEPLOY,
  METRIC_NAMESPACE_GOVERNANCE,
  METRIC_NAMESPACE_RECONCILER,
  METRIC_NAMESPACE,
  METRIC_NODE_COLD_START,
  METRIC_NODE_DURATION_MS,
  METRIC_NODE_FAILURE,
  METRIC_NODE_QUEUE_WAIT_MS,
  METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
  METRIC_PROVISIONER_SWEEP_ERRORS,
  METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
  METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK,
  DIMENSION_ACCESS,
  DIMENSION_RELEASE_MODE,
  DIMENSION_WORKFLOW_ID,
  DIMENSION_AGENT_ID,
} from "../src/utils/metrics-constants";
import {
  EVAL_DRIFT_NAMESPACE,
  METRIC_DRIFT_DELTA,
  DIMENSION_ENVIRONMENT_EVAL,
} from "../src/utils/eval-metrics-constants";
import {
  METRIC_MODEL_PRICES_REFRESHED,
  MODEL_PRICE_METRIC_DIMENSION_ENVIRONMENT,
  MODEL_PRICE_METRIC_NAMESPACE,
} from "../src/utils/model-price-metrics-constants";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import { LAMBDA_ARCHITECTURE, NODE_RUNTIME } from "./runtime-constants";
import { describeAlarm } from "./runbook-links";
import { resolveAlarmThresholds } from "./alarm-thresholds";
import { SLO_SUBSYSTEMS, sloCompositeName } from "./slo-subsystems";
import { wireLiveMembershipReads } from "./live-membership";
import {
  grantRoleGateModeRead,
  roleGateModeEnvironment,
} from "./role-gate-mode";

// --- Cost-reconciler metric contract (pinned literals; see
// cost-ledger-reconciler.ts `emitMetrics`). Not exported from
// metrics-constants.ts because that module is the TS-mirror of the
// Python arbiter tier's Citadel/Workflows contract specifically; the
// cost-reconciler metrics are TS-only and namespaced separately
// (Citadel/CostReconciler), so they are pinned locally here instead of
// being retyped ad hoc below.
const COST_RECONCILER_NAMESPACE = "Citadel/CostReconciler";
const METRIC_ABS_ESTIMATE_DRIFT_PCT = "AbsEstimateDriftPct";
const METRIC_WINDOWS_RECONCILED = "WindowsReconciled";
const METRIC_UNMATCHED_LEDGER_MODELS = "UnmatchedLedgerModels";
const METRIC_LEDGER_TOKENS = "LedgerTokens";
const METRIC_METRIC_TOKENS = "MetricTokens";
const METRIC_TIER_B_ACTIVE = "TierBActive";
const DIMENSION_ENVIRONMENT = "Environment";

// --- Governance escalation metric contract (pinned literal; see
// arbiter/workerWrapper/tools/escalate.py). Already alarmed by
// arbiter-stack's OffFrontierEscalationAlarm — surfaced on the dashboard
// only, never re-alarmed here.
const GOVERNANCE_NAMESPACE = "CitadelGovernance";
const METRIC_OFF_FRONTIER_ESCALATIONS = "OffFrontierEscalations";

export interface TelemetryStackProps extends cdk.StackProps {
  environment: string;
  /** Shared EventBridge bus (from BackendStack) — telemetry now PUBLISHES cost.budget.* here too (pass 1), in addition to consuming usage events. */
  agentEventBus: events.IEventBus;
  /** Model catalog table (from BackendStack) — read access for pass-2 pricing lookup. */
  modelCatalogTable: dynamodb.ITable;
  /** Cognito user pool backing the cost-query HttpApi's JWT authorizer. */
  userPool: cognito.IUserPool;
  /**
   * Deploy-time frontend origin for CORS (e.g. the CloudFront domain).
   * Sourced from env/CDK context, NOT the FrontendStack construct, to
   * avoid a Telemetry<->Frontend circular stack dependency.
   */
  frontendOrigin: string;
  /**
   * Name of the CloudWatch log group receiving Bedrock model-invocation
   * logs (an account-level, operator opt-in feature provisioned outside
   * this stack). Sourced from env/CDK context like `frontendOrigin`
   * above. When unset, Tier B reconciliation stays inactive: no IAM
   * grant is added and the reconciler's `BEDROCK_INVOCATION_LOG_GROUP`
   * env var is left unset, which the reconciler already treats as
   * "log_group_unconfigured". Never a wildcard/glob — the IAM grant
   * below is scoped to exactly this one log group's ARN.
   */
  bedrockInvocationLogGroupName?: string;
  /**
   * Executions table (from BackendStack/ArbiterStack) — read-only
   * ownership resolution for GET /traces/by-execution/{executionId}
   * (design §1: executions.orgId is the direct ownership check).
   */
  executionsTable: dynamodb.ITable;
  /**
   * Conversations table (from ProjectsStack) — threaded for
   * completeness/future use; the current ownership check for
   * GET /traces/by-conversation/{conversationId} resolves directly via
   * projectsTable (conversations are keyed by projectId, no separate
   * conversationId indirection to look up).
   */
  conversationsTable: dynamodb.ITable;
  /**
   * Projects table (from ProjectsStack) — read-only ownership resolution
   * for GET /traces/by-conversation/{conversationId} (design §1:
   * conversation -> projectId -> projects.orgId).
   */
  projectsTable: dynamodb.ITable;
  /**
   * Reused platform alarm topic (from BackendStack, decision ab73ae1b's
   * notifier-reuse call) — every new platform-health alarm below attaches
   * here. No new SNS topic is created by this stack.
   */
  alarmTopic: sns.ITopic;
  /**
   * The single AppSync API's id (from BackendStack) — the concrete
   * `GraphQLAPIId` dimension for the AppSync 5XX alarm and dashboard
   * widgets (design §2 API health / §3 alarm A3).
   */
  appSyncApiId: string;
  /**
   * Workflows table (from BackendStack) — read-only source for the
   * replay package's `workflow` section (CIT-026 design §4).
   */
  workflowsTable: dynamodb.ITable;
  /**
   * Agent-config table (from BackendStack) — read-only source for the
   * replay package's `agentConfig` section.
   */
  agentConfigTable: dynamodb.ITable;
  /**
   * Execution-specifications table (from BackendStack via ProjectsStack) —
   * read-only source for the replay package's `execSpec` section.
   */
  executionSpecificationsTable: dynamodb.ITable;
  /**
   * Model-config table (from BackendStack) — read-only source for the
   * replay package's `modelConfig` section.
   */
  modelConfigTable: dynamodb.ITable;
  /**
   * Governance ledger table (from ArbiterStack) — read-only source for
   * the replay package's `findings` section, queried via its
   * `workflow-index` GSI.
   */
  governanceLedgerTable: dynamodb.ITable;
  /**
   * Shared access-logs bucket (from BackendStack) — the ReplayPackageBucket
   * writes its S3 server access logs here under a dedicated prefix,
   * mirroring the documentBucket/codeBucket convention
   * (backend-stack.ts's `serverAccessLogsBucket`/`serverAccessLogsPrefix`)
   * rather than creating a second logs bucket.
   */
  accessLogsBucket: s3.Bucket;
  /**
   * Git commit SHA at build/deploy time, threaded into the replay
   * package's `producerCommit` envelope field (CIT-026 design §4 gap:
   * "producerCommit needs COMMIT_SHA"). Left unset in local/dev synths —
   * the envelope honestly reports `null` rather than a fabricated value.
   */
  commitSha?: string;
  /**
   * CIT-103 Pass A: eval-run tables (from BackendStack) — read/write
   * source for eval-case-scorer/eval-run-aggregator's per-case and
   * per-run score persistence. evalCasesTable is read-only (case
   * definitions); evalRunsTable/evalRunCaseResultsTable need read+write
   * (SET scoreVector/scoreAggregates). No new stack dependency:
   * TelemetryStack already depends on BackendStack (see
   * ReplayPackageHandlerFunction's identical executionsTable/
   * conversationsTable/etc. sourcing above).
   */
  evalCasesTable: dynamodb.ITable;
  evalRunsTable: dynamodb.ITable;
  evalRunCaseResultsTable: dynamodb.ITable;
  /**
   * Phase 2 (production sampling) — admin-authored sampling config +
   * captured/scored production-sample tables (from BackendStack). Same
   * cross-stack-dependency rationale as evalCasesTable/evalRunsTable
   * above (TelemetryStack already depends on BackendStack).
   */
  evalSamplingConfigTable: dynamodb.ITable;
  evalProdSamplesTable: dynamodb.ITable;
  /**
   * Phase 3 (drift detection) — comma-separated agentIds the scheduled
   * eval-drift-detector checks each cycle. Optional; an empty/unset
   * value means the detector no-ops (never fabricates an agent list by
   * Scanning EvalProdSamples — see eval-drift-detector.ts's module doc).
   */
  evalDriftAgentIds?: string;
  /**
   * Shared idempotency table (from BackendStack) — reused by
   * eval-sampling-selector.ts's IdempotencyGuard (keyed on runId) so a
   * redelivered terminal signal is a no-op. Same table every other
   * IdempotencyGuard consumer in the codebase uses (agent-message-handler.ts,
   * app-invoke-handler.ts, gateway-registration-handler.ts) — no new table.
   */
  idempotencyTable: dynamodb.ITable;
}

/**
 * TelemetryStack — Invocation cost ledger (pass 1: usage-only, no pricing math).
 *
 * Deliberate convention deviation: the cost-ledger table uses
 * `removalPolicy: RETAIN` (not the project-wide DESTROY default) because it
 * is a financial/audit record a later reconciler compares against; losing
 * it on `cdk destroy` is unacceptable. PITR remains enabled regardless.
 */
export class TelemetryStack extends cdk.Stack {
  public readonly costLedgerTable: dynamodb.Table;
  public readonly costLedgerWriterFunction: lambda.Function;
  public readonly costLedgerReconcilerFunction: lambda.Function;
  public readonly costQueryHandlerFunction: lambda.Function;
  public readonly costBudgetHandlerFunction: lambda.Function;
  public readonly costBudgetEvaluatorFunction: lambda.Function;
  public readonly traceQueryHandlerFunction: lambda.Function;
  /**
   * Execution replay package bucket (CIT-026 design §2b) — dedicated,
   * NOT the shared backend document bucket (which has permissive
   * upload CORS for a different purpose). BPA on, SSE on, ~7-day
   * lifecycle.
   */
  public readonly replayPackageBucket: s3.Bucket;
  public readonly replayPackageHandlerFunction: lambda.Function;
  public readonly costHttpApi: apigatewayv2.HttpApi;
  /** HttpApi endpoint URL — threaded into FrontendStack (pass 2) as `aws_cost_api_url`. */
  public readonly costApiUrl: string;
  /** Platform-health dashboard name (design §2; decision ab73ae1b). */
  public readonly platformHealthDashboardName: string;
  /**
   * Phase 2 (production sampling) — admin-only resolver Lambda, exposed
   * so GovernanceStack (which owns the real appSyncApi L2 construct) can
   * attach the AppSync Lambda data source + resolvers cross-stack.
   */
  public readonly evalSamplingConfigResolverFunction: lambda.Function;
  /**
   * Board task 4cc234d1 — admin-only, read-only Query.getPlatformAlarms.
   * Surfaces the state of this stack's OWN citadel-* CloudWatch alarms
   * (DlqNotEmptyAlarm and sibling SLO alarms) — creates no new alarms.
   * Deterministic functionName so BackendStack's addPlatformHealthResolver
   * can import it by ARN (same cross-stack pattern as
   * evalSamplingConfigResolverFunction above, decision d36fbbf7).
   */
  public readonly platformHealthResolverFunction: lambda.Function;

  constructor(scope: Construct, id: string, props: TelemetryStackProps) {
    super(scope, id, props);
    wireLiveMembershipReads(this, props.environment);

    // --- Cost ledger table -------------------------------------------------
    // PK = ORG#<orgId> (unknown -> ORG#UNKNOWN), SK = <capturedAt>#<eventId>:<callIndex>.
    // Time-prefixed SK on the base table AND every GSI means org/project/app/
    // agent/workflow time-range rollups are all plain `Query`s — no separate
    // global time-bucket GSI (that would create a hot partition).
    this.costLedgerTable = new dynamodb.Table(this, "CostLedgerTable", {
      tableName: `citadel-cost-ledger-${props.environment}`,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 4 sparse GSIs — key attrs are only written on rows that have that
    // dimension (writer's responsibility), so e.g. a non-workflow invocation
    // never appears in WorkflowIndex. Projection ALL: report queries need
    // cost + tokens + modelKey without a base-table hydrate.
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "ProjectIndex",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "AppIndex",
      partitionKey: { name: "GSI2PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI2SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "AgentIndex",
      partitionKey: { name: "GSI3PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI3SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "WorkflowIndex",
      partitionKey: { name: "GSI4PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI4SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Sparse BudgetIndex GSI — written ONLY on budget rows (GSI5PK/GSI5SK
    // set exclusively by the PUT /budgets/{scope} handler). Lets the
    // scheduled evaluator enumerate every budget across every org via a
    // single `Query GSI5PK='BUDGET'` instead of a table Scan, keeping
    // "never Scan on any cost-surface access path" true as the ledger grows.
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "BudgetIndex",
      partitionKey: { name: "GSI5PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI5SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Phase 2 §2.6 — sparse GSI6 EvalContextIndex: written ONLY on rows
    // tagged costContext:"eval" (judge-invocation usage,
    // cost-ledger-writer.ts's handleEvalUsageCaptured). Lets an operator
    // Query "all judge spend for org X" independently of the base-table
    // org rollup, which excludes these rows entirely (cost-aggregate.ts).
    this.costLedgerTable.addGlobalSecondaryIndex({
      indexName: "EvalContextIndex",
      partitionKey: { name: "GSI6PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI6SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // --- Shared per-stack async DLQ (CIT-125 slice A) ----------------------
    // Function-level Lambda DeadLetterConfig, matching governance-notifier's
    // established shape (governance-stack.ts) — catches handler-throw drops
    // that Lambda's internal async retry exhausts, which an EventBridge
    // target-level DLQ cannot see. Every consumer Lambda defined in THIS
    // stack sets `deadLetterQueue: telemetryAsyncDlq`. Raw EventBridge
    // envelope lands on the queue (no onFailure wrapper) so a redrive can
    // re-publish it verbatim (docs/runbooks/DLQ_REDRIVE.md, slice C).
    const telemetryAsyncDlq = new sqs.Queue(this, "TelemetryAsyncDlq", {
      queueName: `citadel-telemetry-async-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    // --- Writer Lambda -------------------------------------------------
    // Reuses the shared `dist/lambda` asset root every other TS Lambda in
    // this codebase compiles into (backend/src/lambda convention) — no new
    // telemetry-specific src dir / bundling config.
    this.costLedgerWriterFunction = new lambda.Function(
      this,
      "CostLedgerWriter",
      {
        functionName: `citadel-cost-ledger-writer-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "cost-ledger-writer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          MODEL_CATALOG_TABLE: props.modelCatalogTable.tableName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          ENVIRONMENT: props.environment,
        },
        logGroup: new logs.LogGroup(this, "CostLedgerWriterLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    // Least-privilege: writer may write the ledger table and read pricing
    // from the model catalog. Agent config table is read-only for tag
    // propagation (GetItem by agentId).
    this.costLedgerTable.grantWriteData(this.costLedgerWriterFunction);
    props.modelCatalogTable.grantReadData(this.costLedgerWriterFunction);
    props.agentConfigTable.grantReadData(this.costLedgerWriterFunction);

    // --- EventBridge rules (3, all targeting the same writer) -------------
    // Writer branches on `source`/`detail-type` internally; patterns can't
    // correlate across sources, so the dedupe rule is enforced in the writer.
    const retryProps = { retryAttempts: 2, maxEventAge: cdk.Duration.hours(2) };

    const taskCompletionRule = new events.Rule(this, "TaskCompletionRule", {
      eventBus: props.agentEventBus,
      description:
        "Routes worker task-completion usage events to the cost-ledger writer",
      eventPattern: {
        source: ["task.completion"],
        detailType: ["task.completion"],
      },
    });
    taskCompletionRule.addTarget(
      new targets.LambdaFunction(this.costLedgerWriterFunction, retryProps),
    );

    const intakeUsageRule = new events.Rule(this, "IntakeUsageRule", {
      eventBus: props.agentEventBus,
      description:
        "Routes intake-runtime usage events to the cost-ledger writer",
      eventPattern: {
        source: ["agent_intake.usage"],
        detailType: ["intake.usage.captured"],
      },
    });
    intakeUsageRule.addTarget(
      new targets.LambdaFunction(this.costLedgerWriterFunction, retryProps),
    );

    const workflowNodeCompletedRule = new events.Rule(
      this,
      "WorkflowNodeCompletedRule",
      {
        eventBus: props.agentEventBus,
        description:
          "Routes workflow-node-completed usage events to the cost-ledger writer",
        eventPattern: {
          source: ["citadel.workflows"],
          detailType: ["workflow.node.completed"],
        },
      },
    );
    workflowNodeCompletedRule.addTarget(
      new targets.LambdaFunction(this.costLedgerWriterFunction, retryProps),
    );

    // Phase 2 §2.6: judge-invocation token usage (emitted by
    // arbiter/eval_judge/index.py after every Bedrock converse() call) —
    // 4th consumed source, always tagged costContext:"eval" by the writer.
    const evalUsageCapturedRule = new events.Rule(
      this,
      "EvalUsageCapturedRule",
      {
        eventBus: props.agentEventBus,
        description:
          "Routes judge-invocation usage events (source citadel.eval.usage) " +
          "to the cost-ledger writer, tagged costContext:'eval'",
        eventPattern: {
          source: ["citadel.eval.usage"],
          detailType: ["eval.usage.captured"],
        },
      },
    );
    evalUsageCapturedRule.addTarget(
      new targets.LambdaFunction(this.costLedgerWriterFunction, retryProps),
    );

    // --- Cost ledger reconciler (Tier A aggregate drift, Tier B skeleton) --
    // Scheduled hourly: compares aggregate ledger token totals against
    // AWS/Bedrock CloudWatch token metrics per model per hour-aligned
    // window and emits a drift metric. Never flips a ledger row's
    // `estimate:true` — an aggregate comparison cannot honestly produce a
    // per-row actual (Tier B, which would, is a feature-flagged-off
    // skeleton this story).
    this.costLedgerReconcilerFunction = new lambda.Function(
      this,
      "CostLedgerReconciler",
      {
        functionName: `citadel-cost-ledger-reconciler-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "cost-ledger-reconciler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.minutes(5),
        environment: {
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          MODEL_CATALOG_TABLE: props.modelCatalogTable.tableName,
          ENVIRONMENT: props.environment,
          SETTLE_LAG_MINUTES: "15",
          MAX_WINDOWS_PER_RUN: "6",
          METRIC_NAMESPACE: "Citadel/CostReconciler",
          // Tier B activation is a SEPARATE operational toggle from this
          // IAM/plumbing pass — kept off by default. Setting it to "true"
          // without also configuring BEDROCK_INVOCATION_LOG_GROUP leaves
          // Tier B cleanly inactive (logged, never Scans/Filters).
          COST_RECONCILER_TIER_B_ENABLED: "false",
          // Bedrock model-invocation logging is an opt-in, account-level
          // setting; its destination log group is env-configured (not SSM)
          // to match every other reconciler knob above — set once per
          // deploy once Tier B is actually being turned on. Left unset by
          // default: absence is exactly what keeps Tier B "inactive when
          // unconfigured" even if the enable flag above is flipped.
          ...(props.bedrockInvocationLogGroupName
            ? {
                BEDROCK_INVOCATION_LOG_GROUP:
                  props.bedrockInvocationLogGroupName,
              }
            : {}),
          MAX_LOG_EVENTS_PER_WINDOW: "10000",
        },
        logGroup: new logs.LogGroup(this, "CostLedgerReconcilerLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    // Least-privilege inline policy — deliberately NOT
    // `grantReadWriteData`, which would also grant Delete/BatchWrite the
    // reconciler never needs. Read-modify-write only, via conditional
    // Put/Update, so a reconciler failure can never corrupt a ledger row.
    this.costLedgerReconcilerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:Query",
          "dynamodb:Scan",
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
        ],
        resources: [
          this.costLedgerTable.tableArn,
          `${this.costLedgerTable.tableArn}/index/*`,
        ],
      }),
    );
    this.costLedgerReconcilerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:GetMetricData"],
        // GetMetricData has no resource-level permission support.
        resources: ["*"],
      }),
    );
    this.costLedgerReconcilerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": "Citadel/CostReconciler" },
        },
      }),
    );

    // Tier B: FilterLogEvents against the Bedrock model-invocation log
    // group, scoped to that specific log group's ARN (never '*' or a
    // name-glob pattern). The log group itself is provisioned by the
    // OPERATOR's Bedrock model-invocation-logging opt-in (outside this
    // stack — it's an account-level Bedrock setting, not a CDK-managed
    // resource here). Grant is added ONLY when the log group name is
    // configured (props.bedrockInvocationLogGroupName), which mirrors
    // the reconciler's own "inactive when unconfigured" contract: no
    // grant means no possible IAM-side over-scoping to guard against.
    if (props.bedrockInvocationLogGroupName) {
      this.costLedgerReconcilerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["logs:FilterLogEvents"],
          resources: [
            cdk.Arn.format(
              {
                service: "logs",
                resource: "log-group",
                resourceName: `${props.bedrockInvocationLogGroupName}:*`,
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
              },
              this,
            ),
          ],
        }),
      );
    }
    // Tier B recompute reuses the writer's cost-compute pricing lookup —
    // read-only access to the model catalog table, same grant shape the
    // writer already holds.
    props.modelCatalogTable.grantReadData(this.costLedgerReconcilerFunction);

    // cdk-nag: GetMetricData has no resource-level permission support (AWS
    // requires '*'); PutMetricData is narrowed via a namespace condition
    // instead of a resource ARN (CloudWatch metric APIs are not ARN-
    // addressable). Both statements are already scoped as tightly as the
    // service allows.
    NagSuppressions.addResourceSuppressions(
      this.costLedgerReconcilerFunction.role!,
      [
        {
          id: "AwsSolutions-IAM5",
          reason:
            "cloudwatch:GetMetricData has no resource-level scoping (AWS " +
            "requires Resource:* for this action); cloudwatch:PutMetricData " +
            "is narrowed via a StringEquals cloudwatch:namespace condition " +
            "instead of a resource ARN, since CloudWatch metrics are not " +
            "ARN-addressable.",
          appliesTo: ["Resource::*"],
        },
      ],
      true,
    );

    const costReconcilerScheduleRule = new events.Rule(
      this,
      "CostReconcilerScheduleRule",
      {
        description:
          "Hourly trigger for the cost-ledger reconciler (Tier A aggregate drift)",
        schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      },
    );
    costReconcilerScheduleRule.addTarget(
      new targets.LambdaFunction(this.costLedgerReconcilerFunction),
    );

    // --- Provisioner role orphan sweeper (CIT-602) ---------------------------
    // createDataStore mints a transient citadel-ds-prov-<dataStoreId> role and
    // deletes it in a `finally`. A timeout or crash in between, or a failed
    // delete, orphans it. No existing scheduled function holds IAM rights on
    // datastore roles (the reconciler and the health monitor do not), so a small
    // dedicated function sweeps them hourly. It lives in this stack, with the
    // other scheduled reconcilers, because the backend stack is being split and
    // must not gain resources. It deletes a role only when its name starts
    // with citadel-ds-prov-, it carries the citadel:transient tag, and it is
    // older than two hours (the resolver times out at 10 minutes); the code
    // enforces the tag and age, IAM enforces the name prefix.
    // PROVISIONER_SWEEP_DRY_RUN=true makes it log without deleting. Errors alarm
    // as citadel-provisioner-role-sweeper (docs/RUNBOOKS.md).
    const provisionerRoleSweeperFunction = new lambda.Function(
      this,
      "ProvisionerRoleSweeperFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "provisioner-role-sweeper-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          ENVIRONMENT: props.environment,
          PROVISIONER_SWEEP_DRY_RUN: "false",
          PROVISIONER_SWEEP_MAX_ROLES: "25",
        },
        timeout: cdk.Duration.minutes(5),
        logGroup: new logs.LogGroup(
          this,
          "ProvisionerRoleSweeperFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );
    // iam:ListRoles has no resource-level scoping (the account's roles are
    // listed, then filtered by name prefix in code), so Resource must be "*".
    provisionerRoleSweeperFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["iam:ListRoles"],
        resources: ["*"],
      }),
    );
    // Everything else is scoped to the provisioner role family. No action here
    // creates a role or writes a role policy, so no permissions boundary is
    // involved (minting-grants guard).
    provisionerRoleSweeperFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "iam:GetRole",
          "iam:ListRolePolicies",
          "iam:DeleteRolePolicy",
          "iam:ListAttachedRolePolicies",
          "iam:DetachRolePolicy",
          "iam:DeleteRole",
        ],
        resources: [`arn:aws:iam::${this.account}:role/citadel-ds-prov-*`],
      }),
    );
    // Run counts (Citadel/Reconciler ProvisionerRolesSwept and
    // ProvisionerRoleSweepErrors). PutMetricData has no resource-level scoping,
    // so Resource is "*", narrowed by the namespace condition.
    provisionerRoleSweeperFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": METRIC_NAMESPACE_RECONCILER },
        },
      }),
    );
    new events.Rule(this, "ProvisionerRoleSweeperSchedule", {
      description:
        "Hourly sweep of orphaned citadel-ds-prov-* provisioner roles older than 2 hours",
      schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      targets: [
        new targets.LambdaFunction(provisionerRoleSweeperFunction, {
          retryAttempts: 1,
          maxEventAge: cdk.Duration.minutes(30),
        }),
      ],
    });

    // --- Cost query API (org-scoped summary/series; budgets is a
    // separate Lambda below) --------------------------------------------
    // HttpApi + HttpUserPoolAuthorizer are stable (graduated) L2 constructs
    // at aws-cdk-lib ^2.260 — no alpha package needed.
    this.costQueryHandlerFunction = new lambda.Function(
      this,
      "CostQueryHandler",
      {
        functionName: `citadel-cost-query-handler-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "cost-query-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          ENVIRONMENT: props.environment,
        },
        logGroup: new logs.LogGroup(this, "CostQueryHandlerLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // Read-only role: this Lambda now serves ONLY GET /cost/summary and
    // GET /cost/series (budgets moved to CostBudgetHandler below), so its
    // role carries dynamodb:Query and nothing else — never UpdateItem,
    // never Delete, never Scan.
    this.costQueryHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [this.costLedgerTable.tableArn],
      }),
    );

    // --- Cost budgets API (GET /budgets + PUT /budgets/{scope}) -----------
    // Split into its own Lambda (query/budgets IAM split, per architect
    // design) so the read-only query role above can never call
    // UpdateItem. This Lambda owns the entire BUDGET# SK domain
    // (list + upsert), co-locating that domain's read+write behind one
    // role rather than splitting it further.
    //
    // HONEST LIMITATION: IAM cannot scope UpdateItem to the BUDGET# SK
    // namespace — dynamodb:LeadingKeys constrains the PARTITION key only,
    // and PK=ORG#<org> comes from a verified JWT claim (this Lambda serves
    // every org), so neither SK-level nor per-org IAM scoping of the write
    // is possible. This grant is table-wide at the IAM layer; the real
    // guarantee this split provides is a ROLE-LEVEL read-vs-write
    // separation — the query Lambda's role can never call UpdateItem at
    // all, full stop. Within this Lambda, the app-level
    // validatePutBudgetBody + parseBudgetScope guard (cost-budget-handler.ts)
    // is what stands between this grant and an accidental overwrite of a
    // rollup row, by rejecting anything that doesn't resolve to a
    // BUDGET# SK before an UpdateCommand is ever built.
    this.costBudgetHandlerFunction = new lambda.Function(
      this,
      "CostBudgetHandler",
      {
        functionName: `citadel-cost-budget-handler-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "cost-budget-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          ENVIRONMENT: props.environment,
        },
        logGroup: new logs.LogGroup(this, "CostBudgetHandlerLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    this.costBudgetHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query", "dynamodb:UpdateItem"],
        resources: [this.costLedgerTable.tableArn],
      }),
    );

    // --- Trace query API (waterfall trace viewer, pass 1) -----------------
    // Reuses the SAME costHttpApi/JWT authorizer (design §4 "CONFIG
    // DECISION" — zero new frontend/CDK config, invariant 7). Read-only
    // role: dynamodb:GetItem/BatchGetItem on the 3 ownership tables + the
    // trace-read grant for the selected TRACE_BACKEND (xray:GetTraceSummaries/
    // BatchGetTraces for `xray`, the Logs Insights actions for `spans`) —
    // NEVER a write action, NEVER xray:Put* (invariant 3). Ownership
    // (execution/conversation -> org)
    // is checked in-Lambda BEFORE any X-Ray call (invariant 1); the raw
    // /traces/{traceId} route no longer exists (CIT-657 PR 7) — see
    // trace-query-handler.ts.
    const traceBackend = resolveTraceBackend();
    this.traceQueryHandlerFunction = new lambda.Function(
      this,
      "TraceQueryHandler",
      {
        functionName: `citadel-trace-query-handler-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "trace-query-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          EXECUTIONS_TABLE: props.executionsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          // ENVIRONMENT also labels the metric dimension in utils/emf.ts.
          // ROLE_GATE_PARAMETER (CIT-657 PR 7): a platform admin's read of
          // another organisation's trace reads the role-gate mode (owned by
          // BackendStack, referenced by deterministic name). Unset, the mode
          // resolves to strict.
          ...roleGateModeEnvironment(props.environment),
          // Dual-backend dispatch (design §3 "SIMPLEST safe option"):
          // defaults to `xray` until an operator flips this to `spans`,
          // once Transaction Search is enabled account-wide. The IAM grant
          // below follows this same value (resolveTraceBackend), so a
          // default deployment can read traces and a flip needs no
          // separate permission change. See docs/TRACING_RUNBOOK.md.
          TRACE_BACKEND: traceBackend,
        },
        logGroup: new logs.LogGroup(this, "TraceQueryHandlerLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // Read-only ownership lookups — GetItem only, on exactly the 3 tables
    // the design's ownership resolution needs. grantReadData (not a
    // broader grantReadWriteData) so this role can never mutate any of
    // them.
    props.executionsTable.grantReadData(this.traceQueryHandlerFunction);
    props.conversationsTable.grantReadData(this.traceQueryHandlerFunction);
    props.projectsTable.grantReadData(this.traceQueryHandlerFunction);
    // CIT-657 PR 7: read the role-gate mode parameter only.
    grantRoleGateModeRead(this.traceQueryHandlerFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    // --- Trace-read grant, selected by TRACE_BACKEND ----------------------
    // The grant follows the backend flag: the role holds EXACTLY the read
    // permission for the backend the Lambda is told to use, never both. The
    // xray grant used to be removed outright after the dev Transaction
    // Search cutover (CIT-181), which left the default `xray` backend with
    // no permission to read traces (CIT-564). Rolling back from `spans` to
    // `xray` is now an env-only change; see docs/TRACING_RUNBOOK.md.
    if (traceBackend === "xray") {
      // xray:GetTraceSummaries / BatchGetTraces take no resource ARN, so
      // Resource:* is unavoidable. Read-only: no xray:Put* (invariant 3).
      this.traceQueryHandlerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["xray:GetTraceSummaries", "xray:BatchGetTraces"],
          resources: ["*"],
        }),
      );
      NagSuppressions.addResourceSuppressions(
        this.traceQueryHandlerFunction.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "xray:GetTraceSummaries and xray:BatchGetTraces are read-only " +
              "X-Ray query actions that take no resource ARN — AWS provides " +
              "no resource-level IAM scoping for either, so Resource:* is " +
              "unavoidable. Authorization for this handler is enforced " +
              "in-Lambda via entry-key ownership (execution/conversation -> " +
              "org) checked BEFORE any X-Ray call; there is no raw trace-id " +
              "route (removed in CIT-657 PR 7). The role holds no xray:Put* and " +
              "no other write action. Selected only when TRACE_BACKEND is " +
              "xray (the default); see docs/TRACING_RUNBOOK.md.",
            appliesTo: ["Resource::*"],
          },
        ],
        true,
      );
    } else {
      // Transaction Search span-query port (design §3 dual-backend, §4
      // "Least-privilege IAM").
      //
      // logs:StartQuery DOES support resource-level scoping (unlike
      // GetQueryResults/StopQuery, which operate on an opaque queryId with
      // no ARN to scope to) — scoped to the aws/spans log-group ARN
      // Transaction Search writes spans into.
      const spansLogGroupArn = `arn:aws:logs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:log-group:aws/spans:*`;

      this.traceQueryHandlerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["logs:StartQuery"],
          resources: [spansLogGroupArn],
        }),
      );

      // logs:GetQueryResults / logs:StopQuery operate on a queryId returned
      // by StartQuery, not a log-group ARN — AWS provides no resource-level
      // scoping for either action, so Resource:* is unavoidable here (design
      // §4). Authorization is enforced in-Lambda before any query is
      // issued, not by IAM resource scoping.
      this.traceQueryHandlerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["logs:GetQueryResults", "logs:StopQuery"],
          resources: ["*"],
        }),
      );

      NagSuppressions.addResourceSuppressions(
        this.traceQueryHandlerFunction.role!,
        [
          {
            id: "AwsSolutions-IAM5",
            reason:
              "logs:GetQueryResults and logs:StopQuery operate on an opaque " +
              "Logs Insights queryId returned by StartQuery, not a log-group " +
              "or other ARN-addressable resource — AWS provides no " +
              "resource-level IAM scoping for either action, so Resource:* " +
              "is unavoidable. logs:StartQuery (the action that DOES support " +
              "scoping) is separately scoped to the aws/spans log-group ARN. " +
              "Authorization for this handler is enforced in-Lambda via " +
              "entry-key ownership (execution/conversation -> org) checked " +
              "BEFORE any query is issued; there is no raw trace-id route " +
              "(removed in CIT-657 PR 7). These are the only Resource:* grants on " +
              "this role when TRACE_BACKEND is spans (the xray read grant " +
              "is selected only for the xray backend — see " +
              "docs/TRACING_RUNBOOK.md). The above is scoped to a single " +
              "log-group ARN (aws/spans); the trailing ':*' in that ARN is " +
              "the log-stream suffix inherent to CloudWatch Logs log-group " +
              "ARN syntax, not a wildcard broadening beyond the aws/spans " +
              "log group — listed here in appliesTo because cdk-nag raises " +
              "a separate granular finding for it on this same " +
              "role/policy.",
            appliesTo: ["Resource::*", `Resource::${spansLogGroupArn}`],
          },
        ],
        true,
      );
    }

    // AwsSolutions-APIG1: the default (auto-created) HttpApi stage needs its
    // own access-log destination — reuses the same
    // ONE_WEEK-retention/DESTROY-on-delete LogGroup convention as every other
    // Lambda log group in this stack, scoped to just this API.
    const costHttpApiAccessLogs = new logs.LogGroup(
      this,
      "CostHttpApiAccessLogs",
      {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    );

    this.costHttpApi = new apigatewayv2.HttpApi(this, "CostHttpApi", {
      apiName: `citadel-cost-api-${props.environment}`,
      corsPreflight: {
        // Wildcard origin is refused outright — this is a JWT-authorized
        // API, and pairing `Access-Control-Allow-Origin: *` with bearer
        // tokens is a broad-CORS anti-pattern regardless of token
        // validation happening server-side. `frontendOrigin` must be a
        // concrete origin. bin/app.ts does NOT fail fast when it's
        // unconfigured — a hard throw would brick a fresh-account bootstrap
        // deploy, since FrontendStack deploys after this stack. Instead it
        // falls back to a non-resolvable `.invalid` placeholder and emits a
        // loud CDK Annotations warning (see lib/frontend-origin.ts).
        allowOrigins: [props.frontendOrigin],
        allowMethods: [
          apigatewayv2.CorsHttpMethod.GET,
          apigatewayv2.CorsHttpMethod.PUT,
          apigatewayv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ["Authorization", "Content-Type"],
        maxAge: cdk.Duration.hours(1),
      },
    });

    // AwsSolutions-APIG1 requires access logging on every stage. HttpApi's
    // default stage is created implicitly by the L2 construct with no
    // logging hook exposed on `HttpApiProps`, so it's reached via the L1
    // escape hatch on the default stage's CfnStage.
    const cfnDefaultStage = this.costHttpApi.defaultStage!.node
      .defaultChild as apigatewayv2.CfnStage;
    cfnDefaultStage.accessLogSettings = {
      destinationArn: costHttpApiAccessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: "$context.requestId",
        ip: "$context.identity.sourceIp",
        requestTime: "$context.requestTime",
        httpMethod: "$context.httpMethod",
        routeKey: "$context.routeKey",
        status: "$context.status",
        integrationErrorMessage: "$context.integrationErrorMessage",
        authorizerError: "$context.authorizer.error",
      }),
    };
    costHttpApiAccessLogs.grantWrite(
      new iam.ServicePrincipal("apigateway.amazonaws.com"),
    );

    // CIT-207: resolve the client id via SSM instead of a cross-stack
    // Fn::ImportValue, then wrap it as an IUserPoolClient for the
    // authorizer's `userPoolClients` list.
    const userPoolClientId = ssm.StringParameter.fromStringParameterName(
      this,
      "UserPoolClientIdParam",
      `/citadel/${props.environment}/cognito/client-id`,
    ).stringValue;
    const costJwtAuthorizerUserPoolClient =
      cognito.UserPoolClient.fromUserPoolClientId(
        this,
        "UserPoolClientLookup",
        userPoolClientId,
      );
    const costJwtAuthorizer =
      new apigatewayv2Authorizers.HttpUserPoolAuthorizer(
        "CostJwtAuthorizer",
        props.userPool,
        { userPoolClients: [costJwtAuthorizerUserPoolClient] },
      );

    const costQueryIntegration =
      new apigatewayv2Integrations.HttpLambdaIntegration(
        "CostQueryIntegration",
        this.costQueryHandlerFunction,
      );
    const costBudgetIntegration =
      new apigatewayv2Integrations.HttpLambdaIntegration(
        "CostBudgetIntegration",
        this.costBudgetHandlerFunction,
      );

    // All 4 routes carry the JWT authorizer — org-scoping inside each
    // handler relies on every request having already been through it.
    // summary/series route to the read-only query Lambda; budgets GET/PUT
    // route to the dedicated budgets Lambda.
    this.costHttpApi.addRoutes({
      path: "/cost/summary",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: costQueryIntegration,
      authorizer: costJwtAuthorizer,
    });
    this.costHttpApi.addRoutes({
      path: "/cost/series",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: costQueryIntegration,
      authorizer: costJwtAuthorizer,
    });
    this.costHttpApi.addRoutes({
      path: "/budgets",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: costBudgetIntegration,
      authorizer: costJwtAuthorizer,
    });
    this.costHttpApi.addRoutes({
      path: "/budgets/{scope}",
      methods: [apigatewayv2.HttpMethod.PUT],
      integration: costBudgetIntegration,
      authorizer: costJwtAuthorizer,
    });

    // Waterfall trace viewer routes (pass 1) — same costHttpApi, same JWT
    // authorizer, new TraceQueryHandler integration. Both routes are
    // GET-only; the handler itself enforces ownership gating in-Lambda
    // (design §1) — the authorizer only proves WHO is calling, not WHAT
    // org/trace they may see. The raw trace id route `/traces/{traceId}` was
    // removed in CIT-657 PR 7 (decision 1bdd694c P6 B).
    const traceQueryIntegration =
      new apigatewayv2Integrations.HttpLambdaIntegration(
        "TraceQueryIntegration",
        this.traceQueryHandlerFunction,
      );

    this.costHttpApi.addRoutes({
      path: "/traces/by-execution/{executionId}",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: traceQueryIntegration,
      authorizer: costJwtAuthorizer,
    });
    this.costHttpApi.addRoutes({
      path: "/traces/by-conversation/{conversationId}",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: traceQueryIntegration,
      authorizer: costJwtAuthorizer,
    });

    // --- Execution replay package (CIT-026, pass 1) ------------------------
    // Dedicated bucket (design §2b) — NOT the shared backend document
    // bucket, which has permissive upload CORS for a different purpose
    // (user document uploads) and a different lifecycle. Block Public
    // Access = all on; SSE (S3-managed now, KMS hook left for CIT-151);
    // lifecycle expiration ~7 days (long enough to download + debug +
    // promote to an eval fixture, short enough to bound at-rest exposure
    // of a sanitised-but-still-sensitive-shaped reproduction).
    this.replayPackageBucket = new s3.Bucket(this, "ReplayPackageBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      // AwsSolutions-S1: reuse the shared access-logs bucket under a
      // dedicated prefix — same convention as documentBucket/codeBucket
      // in backend-stack.ts, no second logs bucket created here.
      serverAccessLogsBucket: props.accessLogsBucket,
      serverAccessLogsPrefix: "replay-packages/",
      lifecycleRules: [
        {
          // Scoped to the on-demand-download prefix only (replay-package-handler.ts
          // replayObjectKey: `ORG#{orgId}/{kind}-{id}/{packageId}.json`). The
          // `eval-runs/` prefix (CIT-102 F4 — per-case artifacts materialized
          // at eval-case completion, TelemetryStack ReplayPackageBucket name
          // published to SSM, see below) is deliberately EXCLUDED from this
          // rule: eval-run artifacts are E11 release evidence with the same
          // RETAIN/no-TTL posture as the EvalRuns/EvalRunCaseResults tables
          // (design §6/§2 — governance findings carry a 90-day TTL, but eval
          // artifacts must outlive that window as release-audit provenance).
          // Do not widen this rule to the whole bucket.
          prefix: "ORG#",
          expiration: cdk.Duration.days(7),
          id: "expire-replay-packages-after-7-days",
        },
      ],
    });

    // ------------------------------------------------------------------
    // CIT-102 F4 — publish the replay-package bucket name to SSM so eval
    // Lambdas (owned by GovernanceStack, which instantiates BEFORE this
    // TelemetryStack in bin/app.ts — see DECISION d36fbbf7) can resolve it
    // at RUNTIME rather than via a synth-time cross-stack construct
    // reference (which would require reordering stack instantiation, an
    // architectural change out of scope here). Naming mirrors the existing
    // SSM parameter convention (`/citadel/<name>-${environment}`, e.g.
    // AuthorizerFunctionArnParam, SessionBucketNameParam in services-stack.ts).
    new ssm.StringParameter(this, "ReplayPackageBucketNameParam", {
      parameterName: `/citadel/eval-replay-bucket-${props.environment}`,
      stringValue: this.replayPackageBucket.bucketName,
      tier: ssm.ParameterTier.STANDARD,
      dataType: ssm.ParameterDataType.TEXT,
    });

    this.replayPackageHandlerFunction = new lambda.Function(
      this,
      "ReplayPackageHandler",
      {
        functionName: `citadel-replay-package-handler-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "replay-package-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        environment: {
          EXECUTIONS_TABLE: props.executionsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          WORKFLOWS_TABLE: props.workflowsTable.tableName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          EXECUTION_SPECS_TABLE: props.executionSpecificationsTable.tableName,
          MODEL_CONFIG_TABLE: props.modelConfigTable.tableName,
          GOVERNANCE_LEDGER_TABLE: props.governanceLedgerTable.tableName,
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          REPLAY_BUCKET: this.replayPackageBucket.bucketName,
          // Hard ceiling enforced again in the handler regardless of this
          // value (design invariant: presigned TTL <= 5 min).
          REPLAY_PRESIGN_TTL_SECONDS: "300",
          ENVIRONMENT: props.environment,
          ...(props.commitSha ? { COMMIT_SHA: props.commitSha } : {}),
        },
        logGroup: new logs.LogGroup(this, "ReplayPackageHandlerLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // Read-only grants on every source table (design invariant: handler
    // role is read-only on source tables, zero write, zero xray:Put*).
    props.executionsTable.grantReadData(this.replayPackageHandlerFunction);
    props.conversationsTable.grantReadData(this.replayPackageHandlerFunction);
    props.projectsTable.grantReadData(this.replayPackageHandlerFunction);
    props.workflowsTable.grantReadData(this.replayPackageHandlerFunction);
    props.agentConfigTable.grantReadData(this.replayPackageHandlerFunction);
    props.executionSpecificationsTable.grantReadData(
      this.replayPackageHandlerFunction,
    );
    props.modelConfigTable.grantReadData(this.replayPackageHandlerFunction);
    props.governanceLedgerTable.grantReadData(
      this.replayPackageHandlerFunction,
    );
    this.costLedgerTable.grantReadData(this.replayPackageHandlerFunction);

    // S3 write ONLY to the new replay bucket — the handler builds the
    // package, PutObjects it, then presigns a GET. No other bucket, no
    // xray:Put* (this role has no X-Ray grant at all).
    this.replayPackageBucket.grantReadWrite(this.replayPackageHandlerFunction);

    const replayPackageIntegration =
      new apigatewayv2Integrations.HttpLambdaIntegration(
        "ReplayPackageIntegration",
        this.replayPackageHandlerFunction,
      );

    this.costHttpApi.addRoutes({
      path: "/replay/by-execution/{executionId}",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: replayPackageIntegration,
      authorizer: costJwtAuthorizer,
    });
    this.costHttpApi.addRoutes({
      path: "/replay/by-conversation/{conversationId}",
      methods: [apigatewayv2.HttpMethod.GET],
      integration: replayPackageIntegration,
      authorizer: costJwtAuthorizer,
    });

    this.costApiUrl = this.costHttpApi.apiEndpoint;
    new cdk.CfnOutput(this, "CostApiUrl", {
      value: this.costApiUrl,
      description:
        "Cost query HttpApi endpoint (consumed by FrontendStack pass 2)",
    });

    // --- Cost budget evaluator (separate Lambda + separate hourly rule) ---
    // Distinct from the reconciler: different purpose (budget breach vs
    // token drift), independent failure isolation, and needs
    // events:PutEvents (reconciler is metric-only, never publishes).
    this.costBudgetEvaluatorFunction = new lambda.Function(
      this,
      "CostBudgetEvaluator",
      {
        functionName: `citadel-cost-budget-evaluator-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "cost-budget-evaluator.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.minutes(5),
        environment: {
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          ENVIRONMENT: props.environment,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
        },
        logGroup: new logs.LogGroup(this, "CostBudgetEvaluatorLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    // Least-privilege: enumerate budgets via the sparse BudgetIndex GSI,
    // read period-to-date spend via the base table, and conditionally
    // UpdateItem the dedupe/notified map on the budget row itself. Never
    // Scan, never Delete, never write a ledger usage row.
    this.costBudgetEvaluatorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query", "dynamodb:UpdateItem"],
        resources: [
          this.costLedgerTable.tableArn,
          `${this.costLedgerTable.tableArn}/index/BudgetIndex`,
        ],
      }),
    );

    // Telemetry becomes an EventBridge *publisher* for the first time
    // (previously consume-only) — scoped to the shared bus only.
    props.agentEventBus.grantPutEventsTo(this.costBudgetEvaluatorFunction);

    const costBudgetEvaluatorScheduleRule = new events.Rule(
      this,
      "CostBudgetEvaluatorScheduleRule",
      {
        description:
          "Hourly trigger for the cost budget evaluator (breach/threshold detection)",
        schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      },
    );
    costBudgetEvaluatorScheduleRule.addTarget(
      new targets.LambdaFunction(this.costBudgetEvaluatorFunction),
    );

    // ========================================================================
    // CIT-103 Pass A — EvalCaseScorer + EvalRunAggregator
    // ========================================================================
    //
    // Homed HERE (not GovernanceStack, where eval-run-resolver/eval-runner/
    // eval-conversation-worker live) because both Lambdas need
    // this.costLedgerTable (owned by this stack) and props.governanceLedgerTable
    // (from ArbiterStack) for tool_accuracy/cost/policy_compliance scoring —
    // GovernanceStack instantiates BEFORE both ArbiterStack and this stack
    // in bin/app.ts, so it cannot hold direct construct references to
    // either table (same DECISION d36fbbf7 rationale that already forces
    // the replay-bucket SSM-parameter indirection above). Direct Lambda
    // EventBridge targets — no new SQS queue/DLQ (design §2/§7): every
    // write here is idempotent SET, never ADD, so at-least-once
    // EventBridge delivery is safe without a dedicated dispatch queue.
    // No new DLQ means no growth to the DLQ/alarm drift-guard list below.
    const evalCaseScorerFunction = new lambda.Function(
      this,
      "EvalCaseScorerFunction",
      {
        functionName: `citadel-eval-case-scorer-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-case-scorer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_CASES_TABLE: props.evalCasesTable.tableName,
          EVAL_RUN_CASE_RESULTS_TABLE: props.evalRunCaseResultsTable.tableName,
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          GOVERNANCE_LEDGER_TABLE: props.governanceLedgerTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          REPLAY_BUCKET: this.replayPackageBucket.bucketName,
          ENVIRONMENT: props.environment,
          SCORER_VERSION: "v1",
        },
        timeout: cdk.Duration.seconds(60),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "EvalCaseScorerFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    props.evalCasesTable.grantReadData(evalCaseScorerFunction);
    props.evalRunCaseResultsTable.grantReadWriteData(evalCaseScorerFunction);
    this.costLedgerTable.grantReadData(evalCaseScorerFunction);
    props.agentEventBus.grantPutEventsTo(evalCaseScorerFunction);
    // Read-only artifact fetch (eval-scoring-io.ts's readEvalArtifact,
    // via eval-artifact-store.ts's resolveReplayBucketName — the SSM
    // parameter this same stack publishes above). This scorer never
    // WRITES artifacts, only reads them, so a scoped GetObject-only grant
    // (not grantReadWrite) is correct least-privilege.
    this.replayPackageBucket.grantRead(evalCaseScorerFunction);

    new events.Rule(this, "EvalCaseCompletedRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-case-completed-${props.environment}`,
      description:
        "CIT-103 Pass A: routes governance.eval.case.completed " +
        "(emitted by recordCaseCompletion after artifact materialization) " +
        "to eval-case-scorer for deterministic per-dimension scoring.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.case.completed"],
      },
      targets: [
        new targets.LambdaFunction(evalCaseScorerFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    new events.Rule(this, "EvalCaseJudgedRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-case-judged-${props.environment}`,
      description:
        "CIT-103 Pass A -> Pass B: routes governance.eval.case.judged " +
        "(emitted by the arbiter judge handler, Source=citadel.backend — " +
        "same governance-event source convention as escalate.py's " +
        "governance.offfrontier.escalated) back to eval-case-scorer, the " +
        "single writer of eval tables (design §7) — the judge handler " +
        "itself never writes DynamoDB directly.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.case.judged"],
      },
      targets: [
        new targets.LambdaFunction(evalCaseScorerFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    const evalRunAggregatorFunction = new lambda.Function(
      this,
      "EvalRunAggregatorFunction",
      {
        functionName: `citadel-eval-run-aggregator-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-run-aggregator.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_RUNS_TABLE: props.evalRunsTable.tableName,
          EVAL_RUN_CASE_RESULTS_TABLE: props.evalRunCaseResultsTable.tableName,
          EVAL_CASES_TABLE: props.evalCasesTable.tableName,
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
          REPLAY_BUCKET: this.replayPackageBucket.bucketName,
          ENVIRONMENT: props.environment,
          SCORER_VERSION: "v1",
        },
        timeout: cdk.Duration.minutes(2),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "EvalRunAggregatorFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    props.evalRunsTable.grantReadWriteData(evalRunAggregatorFunction);
    props.evalRunCaseResultsTable.grantReadWriteData(evalRunAggregatorFunction);
    props.evalCasesTable.grantReadData(evalRunAggregatorFunction);
    this.costLedgerTable.grantReadData(evalRunAggregatorFunction);
    this.replayPackageBucket.grantRead(evalRunAggregatorFunction);

    new events.Rule(this, "EvalRunCompletedAggregationRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-run-completed-aggregation-${props.environment}`,
      description:
        "CIT-103 Pass A: routes governance.eval.run.completed to " +
        "eval-run-aggregator, which is self-sufficient (design §2) — it " +
        "computes any missing deterministic scoreVector inline before " +
        "writing per-dimension scoreAggregates onto the EvalRun row.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.run.completed"],
      },
      targets: [
        new targets.LambdaFunction(evalRunAggregatorFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    // ========================================================================
    // Phase 2 — Production sampling (EvalSamplingSelector + EvalSampleScorer)
    // ========================================================================
    //
    // Homed HERE for the same DECISION d36fbbf7 rationale as the Pass A
    // scorer Lambdas above: both need this.costLedgerTable (owned by this
    // stack) and props.evalSamplingConfigTable/evalProdSamplesTable (from
    // BackendStack, which instantiates before this stack). Direct Lambda
    // EventBridge targets, no new SQS queue/DLQ — every write here is
    // idempotent SET (or a fail-closed drop), so at-least-once EventBridge
    // delivery is safe without a dedicated dispatch queue.
    const evalSamplingSelectorFunction = new lambda.Function(
      this,
      "EvalSamplingSelectorFunction",
      {
        functionName: `citadel-eval-sampling-selector-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-sampling-selector.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_SAMPLING_CONFIG_TABLE: props.evalSamplingConfigTable.tableName,
          IDEMPOTENCY_TABLE: props.idempotencyTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          REPLAY_BUCKET: this.replayPackageBucket.bucketName,
          ENVIRONMENT: props.environment,
          ...(props.commitSha ? { COMMIT_SHA: props.commitSha } : {}),
          EXECUTIONS_TABLE: props.executionsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          WORKFLOWS_TABLE: props.workflowsTable.tableName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          EXECUTION_SPECS_TABLE: props.executionSpecificationsTable.tableName,
          MODEL_CONFIG_TABLE: props.modelConfigTable.tableName,
          GOVERNANCE_LEDGER_TABLE: props.governanceLedgerTable.tableName,
          COST_LEDGER_TABLE: this.costLedgerTable.tableName,
        },
        timeout: cdk.Duration.seconds(60),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "EvalSamplingSelectorFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    props.evalSamplingConfigTable.grantReadData(evalSamplingSelectorFunction);
    props.idempotencyTable.grantReadWriteData(evalSamplingSelectorFunction);
    // assembleReplayPackage needs the same read-only source-table grants
    // as ReplayPackageHandlerFunction/EvalCaseScorerFunction above — this
    // selector calls the identical unchanged builder function.
    props.executionsTable.grantReadData(evalSamplingSelectorFunction);
    props.conversationsTable.grantReadData(evalSamplingSelectorFunction);
    props.projectsTable.grantReadData(evalSamplingSelectorFunction);
    props.workflowsTable.grantReadData(evalSamplingSelectorFunction);
    props.agentConfigTable.grantReadData(evalSamplingSelectorFunction);
    props.executionSpecificationsTable.grantReadData(
      evalSamplingSelectorFunction,
    );
    props.modelConfigTable.grantReadData(evalSamplingSelectorFunction);
    props.governanceLedgerTable.grantReadData(evalSamplingSelectorFunction);
    this.costLedgerTable.grantReadData(evalSamplingSelectorFunction);
    // Write access to prod-samples/ under the SAME bucket eval-runs/
    // already uses (assembleReplayPackage itself does no S3 I/O; the
    // selector does its own PutObject under a distinct prefix).
    this.replayPackageBucket.grantReadWrite(evalSamplingSelectorFunction);
    props.agentEventBus.grantPutEventsTo(evalSamplingSelectorFunction);

    new events.Rule(this, "EvalSamplingWorkflowCompletionRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-sampling-workflow-completion-${props.environment}`,
      description:
        "Phase 2: routes workflow.completed/workflow.failed (Source " +
        "citadel.workflows) to the sampling selector for EXECUTION-kind " +
        "production-sampling candidates. The selector itself no-ops on " +
        "any org that has not opted in (org opt-in gates everything).",
      eventPattern: {
        source: ["citadel.workflows"],
        detailType: ["workflow.completed", "workflow.failed"],
      },
      targets: [
        new targets.LambdaFunction(evalSamplingSelectorFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    // NOTE (honest gap, see EVENTBRIDGE_CATALOG.md): no production Lambda
    // in this codebase currently emits a `conversation.completed` /
    // Source citadel.conversations signal for a REAL (non-eval-suite)
    // conversation turn — agent-message-handler.ts's storeAgentResponse
    // path writes the transcript row but emits no completion event.
    // eval-sampling-selector.ts's handler already discriminates on this
    // detail-type and is ready to receive it; wiring the EventBridge rule
    // is deferred to whenever that producer lands (out of Phase 2's file
    // plan — agent-message-handler.ts is not a file this phase modifies).
    // CONVERSATION-kind production sampling is therefore not yet reachable
    // in this pass; EXECUTION-kind sampling (workflow.completed/failed) is
    // fully wired above.

    const evalSampleScorerFunction = new lambda.Function(
      this,
      "EvalSampleScorerFunction",
      {
        functionName: `citadel-eval-sample-scorer-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-sample-scorer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_PROD_SAMPLES_TABLE: props.evalProdSamplesTable.tableName,
          REPLAY_BUCKET: this.replayPackageBucket.bucketName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          ENVIRONMENT: props.environment,
        },
        timeout: cdk.Duration.seconds(60),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "EvalSampleScorerFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    props.evalProdSamplesTable.grantReadWriteData(evalSampleScorerFunction);
    // Read-only artifact fetch, same least-privilege rationale as
    // EvalCaseScorerFunction's identical grant above — this scorer never
    // writes S3, only reads the sanitized artifact the selector wrote.
    this.replayPackageBucket.grantRead(evalSampleScorerFunction);
    props.agentEventBus.grantPutEventsTo(evalSampleScorerFunction);

    new events.Rule(this, "EvalSampleCapturedRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-sample-captured-${props.environment}`,
      description:
        "Phase 2: routes governance.eval.sample.captured (emitted by " +
        "eval-sampling-selector.ts after a sanitized artifact is durably " +
        "written) to eval-sample-scorer for deterministic prod-dimension " +
        "scoring + faithfulness judge-request emission.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.sample.captured"],
      },
      targets: [
        new targets.LambdaFunction(evalSampleScorerFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    // Both eval-case-scorer (Pass A) and eval-sample-scorer (Phase 2)
    // subscribe to the SAME governance.eval.case.judged detail-type — the
    // frozen judge.requested/judged contract is reused verbatim for prod
    // samples (design §2.5), with caseId===sampleId as the prod-sample
    // carrier convention. eval-sample-scorer locates its row via a Query
    // on EvalProdSamplesTable's sparse SampleIdIndex GSI and independently
    // no-ops on a zero-result Query when the row it owns does not exist,
    // so both targets on one rule is correct rather than requiring the
    // judge to discriminate. (A GetItem on {orgId,runId} does NOT match
    // the table's real (PK,SK) key schema and would throw instead of
    // missing cleanly — see EvalProdSamplesTable's SampleIdIndex GSI.)
    new events.Rule(this, "EvalSampleJudgedRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-sample-judged-${props.environment}`,
      description:
        "Phase 2: routes governance.eval.case.judged to eval-sample-scorer " +
        "(in addition to EvalCaseJudgedRule's existing eval-case-scorer " +
        "target above) so a prod-sample judged result reaches its single " +
        "writer too — reuses the FROZEN judge.requested/judged contract.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.case.judged"],
      },
      targets: [
        new targets.LambdaFunction(evalSampleScorerFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    // Admin-only resolver: setEvalSamplingConfig / getEvalSamplingConfig /
    // listEvalProdSamples. A plain Lambda datasource (not a direct-DDB
    // resolver) because admin-role gating + rate clamping is TS logic
    // (eval-sampling-config-resolver.ts), same pattern as eval-resolver.ts.
    // AppSync data-source/resolver attachment happens in GovernanceStack
    // (see evalSamplingConfigResolverFunction below, exposed as a public
    // property) because GovernanceStack — not this stack — holds the
    // real `appSyncApi` L2 construct + the LAMBDA_REQUEST/RESPONSE_MAPPING
    // templates used by every other Lambda-backed resolver in the app
    // (interrogationRoundLambdaDataSource above being the in-stack
    // exception, since GovernanceStack's OWN Lambdas can self-attach;
    // this one lives in TelemetryStack for the table/DECISION d36fbbf7
    // reasons in the section banner above, so it must attach from the
    // other side of the stack boundary, same cross-stack pattern as
    // governance-ui-resolver.ts's attachment in ArbiterStack).
    this.evalSamplingConfigResolverFunction = new lambda.Function(
      this,
      "EvalSamplingConfigResolverFunction",
      {
        functionName: `citadel-eval-sampling-config-resolver-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-sampling-config-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_SAMPLING_CONFIG_TABLE: props.evalSamplingConfigTable.tableName,
          EVAL_PROD_SAMPLES_TABLE: props.evalProdSamplesTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "EvalSamplingConfigResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );
    props.evalSamplingConfigTable.grantReadWriteData(
      this.evalSamplingConfigResolverFunction,
    );
    props.evalProdSamplesTable.grantReadData(
      this.evalSamplingConfigResolverFunction,
    );

    // ========================================================================
    // Phase 3 — Drift detection (EvalDriftDetector + EvalDriftFindingWriter)
    // ========================================================================
    //
    // Homed here for the same DECISION d36fbbf7 rationale as Phase 2 above:
    // the detector reads props.evalProdSamplesTable (BackendStack) via its
    // AgentDimTimeIndex GSI, and the finding writer writes
    // props.governanceLedgerTable (ArbiterStack) — both already flow into
    // this stack's props. No new SQS queue/DLQ: the detector's own EMF
    // flush already durably lands in CloudWatch Logs regardless of whether
    // the downstream drift.detected event is delivered, and the finding
    // writer's write is idempotent (write-once ConditionExpression), so
    // at-least-once EventBridge delivery is safe without a dispatch queue.
    const evalDriftDetectorFunction = new lambda.Function(
      this,
      "EvalDriftDetectorFunction",
      {
        functionName: `citadel-eval-drift-detector-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-drift-detector.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVAL_PROD_SAMPLES_TABLE: props.evalProdSamplesTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          ENVIRONMENT: props.environment,
          // Comma-separated agentIds to check each cycle. Deliberately an
          // operator-supplied allowlist rather than a Scan/discovery
          // query — see eval-drift-detector.ts's own module doc ("never
          // Scan EvalProdSamples"). Empty by default; an operator opts
          // specific agents in as production sampling is enabled for them.
          EVAL_DRIFT_AGENT_IDS: props.evalDriftAgentIds ?? "",
        },
        timeout: cdk.Duration.seconds(120),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "EvalDriftDetectorFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    props.evalProdSamplesTable.grantReadData(evalDriftDetectorFunction);
    props.agentEventBus.grantPutEventsTo(evalDriftDetectorFunction);

    // Hourly schedule — same rate as CostReconcilerScheduleRule above.
    // dev-calibrated cadence; TUNE with prod sampling volume (a lower
    // production-sampling rate may warrant a longer period so each
    // window accumulates enough samples to clear DEFAULT_MIN_SAMPLE_COUNT).
    new events.Rule(this, "EvalDriftDetectorScheduleRule", {
      ruleName: `citadel-eval-drift-detector-${props.environment}`,
      description:
        "Phase 3: hourly drift-detection cycle — queries " +
        "EvalProdSamples.AgentDimTimeIndex for current-vs-baseline per " +
        "(agentId, dimension), emits Citadel/EvalDrift EMF, and emits " +
        "governance.eval.drift.detected on a threshold breach.",
      schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      targets: [new targets.LambdaFunction(evalDriftDetectorFunction)],
    });

    const evalDriftFindingWriterFunction = new lambda.Function(
      this,
      "EvalDriftFindingWriterFunction",
      {
        functionName: `citadel-eval-drift-finding-writer-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "eval-drift-finding-writer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          GOVERNANCE_LEDGER_TABLE: props.governanceLedgerTable.tableName,
          // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
          ...ledgerRetentionEnv(),
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "EvalDriftFindingWriterFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
        deadLetterQueueEnabled: true,
        deadLetterQueue: telemetryAsyncDlq,
      },
    );

    // Write access to the arbiter-owned governance ledger — a new grant;
    // no existing TS Lambda writes this table today (only
    // governance-ui-resolver.ts reads it). See eval-drift-finding-writer.ts's
    // module doc for the exact field-mapping rationale onto the Python
    // ledger.py schema this write must match.
    props.governanceLedgerTable.grantWriteData(evalDriftFindingWriterFunction);

    new events.Rule(this, "EvalDriftDetectedRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-eval-drift-detected-${props.environment}`,
      description:
        "Phase 3: routes governance.eval.drift.detected (emitted by " +
        "eval-drift-detector on a threshold breach) to " +
        "eval-drift-finding-writer, which writes a write-once " +
        "GovernanceFinding row into GOVERNANCE_LEDGER_TABLE.",
      eventPattern: {
        source: ["citadel.backend"],
        detailType: ["governance.eval.drift.detected"],
      },
      targets: [
        new targets.LambdaFunction(evalDriftFindingWriterFunction, {
          retryAttempts: 2,
        }),
      ],
    });

    // A7 — eval drift: sustained per-(agent,dimension) DriftDelta breach
    // over 3 cycles is actionable — a single noisy hour should not page.
    // dev-calibrated; TUNE with prod baseline once real sampling volume
    // establishes a stable per-dimension baseline variance.
    const evalDriftAlarm = new cloudwatch.Alarm(this, "EvalDriftAlarm", {
      alarmName: `citadel-eval-drift-${props.environment}`,
      metric: new cloudwatch.Metric({
        namespace: EVAL_DRIFT_NAMESPACE,
        metricName: METRIC_DRIFT_DELTA,
        dimensionsMap: { [DIMENSION_ENVIRONMENT_EVAL]: props.environment },
        statistic: "Maximum",
        period: cdk.Duration.hours(1),
      }),
      threshold: 0.15, // dev-calibrated; TUNE with prod baseline; mirrors eval-drift.ts's DEFAULT_DRIFT_THRESHOLDS
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "Production eval drift sustained above threshold for 3 cycles. " +
          "Runbook: check the eval-drift-detector Lambda logs for the " +
          "breaching (agentId, dimension) pair, review recent " +
          "GovernanceFinding rows (category=eval-drift) in the governance " +
          "UI, and inspect EvalProdSamples for the affected agent.",
        "citadel-eval-drift",
      ),
    });
    evalDriftAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // ========================================================================
    // Platform-health dashboard + SLO alarms (dashboards + alarms story,
    // decision ab73ae1b: TelemetryStack owns them). ONE dashboard;
    // per-stack dashboards deliberately DEFERRED (architect design §1).
    // All 6 new alarms reuse props.alarmTopic — no new SNS topic (§5).
    // ========================================================================

    this.platformHealthDashboardName = `citadel-platform-health-${props.environment}`;

    // --- Section 0: health strip (SingleValue widgets, 1h) -----------------
    const workflowFailuresStripWidget = new cloudwatch.TextWidget({
      markdown: "## Section 0 — Health strip (1h)",
      width: 24,
      height: 1,
    });

    const nodeFailureInsightsQuery = `SELECT SUM("${METRIC_NODE_FAILURE}") FROM SCHEMA("${METRIC_NAMESPACE}", ${DIMENSION_WORKFLOW_ID}, ${DIMENSION_AGENT_ID})`;

    // Every explicitly-named DLQ across the app (arbiter-stack x4,
    // governance-stack x1, registry-stack x1). CloudWatch Metrics
    // Insights WHERE only supports =/!= (no LIKE/wildcards), so a single
    // `SELECT ... WHERE QueueName LIKE 'citadel-%dlq%'` is rejected by
    // CloudWatch at alarm CREATE with a ValidationException. Sum each
    // queue's ApproximateNumberOfMessagesVisible explicitly instead — a
    // plain MathExpression composed from per-queue Metric objects, no
    // Insights SELECT involved. CIT-125 slice A: this list stayed fixed at
    // its pre-existing 7 work/stream/notifier DLQs; the 7 NEW per-stack
    // shared async DLQs (function-level DeadLetterConfig) are alarmed
    // SEPARATELY below by `DlqNotEmptySharedAlarm` — splitting keeps each
    // MathExpression under the CloudWatch metric-math operand limit.
    // Coverage of BOTH lists (this one + the shared one) is asserted
    // exhaustive against every discovered DLQ in the synthesized templates
    // by the STRUCTURAL guard in lib/__tests__/dlq-coverage-structural.test.ts
    // — a new DLQ added anywhere is auto-discovered and must be alarmed by
    // one of the two alarms, or that test fails. No hand-maintained list.
    const allDlqQueueNames = [
      `citadel-worker-agent-dlq-${props.environment}`,
      `citadel-fabricator-dlq-${props.environment}`,
      `citadel-governance-graph-snapshot-on-change-dlq-${props.environment}`,
      `citadel-governance-finding-fanout-dlq-${props.environment}`,
      `citadel-governance-notifier-dlq-${props.environment}`,
      `citadel-registry-sync-dlq-${props.environment}`,
      // CIT-102: eval-dispatch DLQ (governance-stack.ts EvalDispatchDLQ).
      `citadel-eval-dispatch-dlq-${props.environment}`,
    ];
    const dlqDepthMetrics: Record<string, cloudwatch.IMetric> = {};
    allDlqQueueNames.forEach((queueName, i) => {
      dlqDepthMetrics[`dlq${i}`] = new cloudwatch.Metric({
        namespace: "AWS/SQS",
        metricName: "ApproximateNumberOfMessagesVisible",
        dimensionsMap: { QueueName: queueName },
        statistic: "Maximum",
      });
    });
    const dlqDepthSumExpression = Object.keys(dlqDepthMetrics).join(" + ");

    const healthStripWidgets = [
      new cloudwatch.SingleValueWidget({
        title: "Workflow failures (1h)",
        metrics: [
          new cloudwatch.MathExpression({
            expression: nodeFailureInsightsQuery,
            usingMetrics: {},
            label: "NodeFailure (Sum)",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 5,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: "AppSync 5XX (1h)",
        metrics: [
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "5XXError",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 5,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: "Max DLQ depth",
        metrics: [
          new cloudwatch.MathExpression({
            expression: dlqDepthSumExpression,
            usingMetrics: dlqDepthMetrics,
            label: "Max DLQ ApproxMessagesVisible",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 5,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: "Cost-reconciler windows reconciled (1h)",
        metrics: [
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_WINDOWS_RECONCILED,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        setPeriodToTimeRange: true,
        width: 5,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: "Escalations (1h)",
        metrics: [
          new cloudwatch.Metric({
            namespace: GOVERNANCE_NAMESPACE,
            metricName: METRIC_OFF_FRONTIER_ESCALATIONS,
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 4,
        height: 4,
      }),
    ];

    // --- Section 1: API health ---------------------------------------------
    const apiHealthWidgets = [
      new cloudwatch.TextWidget({
        markdown: "## Section 1 — API health",
        width: 24,
        height: 1,
      }),
      new cloudwatch.GraphWidget({
        title: "AppSync errors (4XX/5XX)",
        left: [
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "4XXError",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "Sum",
            period: cdk.Duration.minutes(5),
          }),
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "5XXError",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "Sum",
            period: cdk.Duration.minutes(5),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "AppSync latency (p50/p90) & requests",
        left: [
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "Latency",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "p50",
            period: cdk.Duration.minutes(5),
          }),
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "Latency",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "p90",
            period: cdk.Duration.minutes(5),
          }),
        ],
        right: [
          new cloudwatch.Metric({
            namespace: "AWS/AppSync",
            metricName: "Requests",
            dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
            statistic: "Sum",
            period: cdk.Duration.minutes(5),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "HTTP APIs (cost + gateway) — 5xx/4xx",
        left: [
          new cloudwatch.Metric({
            namespace: "AWS/ApiGatewayV2",
            metricName: "5xx",
            dimensionsMap: { ApiId: this.costHttpApi.apiId },
            statistic: "Sum",
            period: cdk.Duration.minutes(5),
          }),
          new cloudwatch.Metric({
            namespace: "AWS/ApiGatewayV2",
            metricName: "4xx",
            dimensionsMap: { ApiId: this.costHttpApi.apiId },
            statistic: "Sum",
            period: cdk.Duration.minutes(5),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title:
          "Published apps HTTP APIs — 5xx (SEARCH, auto-includes new apps)",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/ApiGateway,ApiId} MetricName="5XXError"', 'Sum', 300)`,
            usingMetrics: {},
            label: "Published app APIs 5XXError",
          }),
        ],
        width: 12,
        height: 6,
      }),
    ];

    // --- Section 2: workflow health (new metrics) ---------------------------
    const workflowHealthWidgets = [
      new cloudwatch.TextWidget({
        markdown: "## Section 2 — Workflow health",
        width: 24,
        height: 1,
      }),
      new cloudwatch.GraphWidget({
        title: "Node duration (p50/p90, ms) — SEARCH across WorkflowId/AgentId",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{${METRIC_NAMESPACE},${DIMENSION_WORKFLOW_ID},${DIMENSION_AGENT_ID}} MetricName="${METRIC_NODE_DURATION_MS}"', 'p50', 300)`,
            usingMetrics: {},
            label: "NodeDurationMs p50",
          }),
          new cloudwatch.MathExpression({
            expression: `SEARCH('{${METRIC_NAMESPACE},${DIMENSION_WORKFLOW_ID},${DIMENSION_AGENT_ID}} MetricName="${METRIC_NODE_DURATION_MS}"', 'p90', 300)`,
            usingMetrics: {},
            label: "NodeDurationMs p90",
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "Queue wait (p90, ms) — SEARCH across WorkflowId/AgentId",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{${METRIC_NAMESPACE},${DIMENSION_WORKFLOW_ID},${DIMENSION_AGENT_ID}} MetricName="${METRIC_NODE_QUEUE_WAIT_MS}"', 'p90', 300)`,
            usingMetrics: {},
            label: "NodeQueueWaitMs p90",
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title:
          "Node failures — per-WorkflowId breakdown (SEARCH) + total (Insights)",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{${METRIC_NAMESPACE},${DIMENSION_WORKFLOW_ID},${DIMENSION_AGENT_ID}} MetricName="${METRIC_NODE_FAILURE}"', 'Sum', 300)`,
            usingMetrics: {},
            label: "NodeFailure by WorkflowId",
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "Cold starts (Sum) — SEARCH across WorkflowId/AgentId",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{${METRIC_NAMESPACE},${DIMENSION_WORKFLOW_ID},${DIMENSION_AGENT_ID}} MetricName="${METRIC_NODE_COLD_START}"', 'Sum', 300)`,
            usingMetrics: {},
            label: "NodeColdStart",
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title:
          "Worker/Supervisor/Fabricator Lambdas — Errors/Throttles/Concurrency/Duration p90",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/Lambda,FunctionName} MetricName="Errors" FunctionName="citadel-worker-wrapper-${props.environment}" OR FunctionName="citadel-supervisor-agent-${props.environment}" OR FunctionName="citadel-fabricator-agent-${props.environment}"', 'Sum', 300)`,
            usingMetrics: {},
            label: "Errors",
          }),
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/Lambda,FunctionName} MetricName="Throttles" FunctionName="citadel-worker-wrapper-${props.environment}" OR FunctionName="citadel-supervisor-agent-${props.environment}" OR FunctionName="citadel-fabricator-agent-${props.environment}"', 'Sum', 300)`,
            usingMetrics: {},
            label: "Throttles",
          }),
        ],
        right: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/Lambda,FunctionName} MetricName="Duration" FunctionName="citadel-worker-wrapper-${props.environment}" OR FunctionName="citadel-supervisor-agent-${props.environment}" OR FunctionName="citadel-fabricator-agent-${props.environment}"', 'p90', 300)`,
            usingMetrics: {},
            label: "Duration p90",
          }),
        ],
        width: 24,
        height: 6,
      }),
    ];

    // --- Section 3: cost & reconciliation ------------------------------------
    const costReconciliationWidgets = [
      new cloudwatch.TextWidget({
        markdown: "## Section 3 — Cost & reconciliation",
        width: 24,
        height: 1,
      }),
      new cloudwatch.GraphWidget({
        title: "Abs estimate drift % (Max) — 25% SLO annotation",
        left: [
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_ABS_ESTIMATE_DRIFT_PCT,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Maximum",
            period: cdk.Duration.hours(1),
          }),
        ],
        leftAnnotations: [
          {
            value: 25,
            label: "25% dev-calibrated SLO threshold",
            color: cloudwatch.Color.RED,
          },
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "Windows reconciled (Sum, liveness) & unmatched ledger models",
        left: [
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_WINDOWS_RECONCILED,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_UNMATCHED_LEDGER_MODELS,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "Ledger tokens vs metric tokens (drift context) & Tier B active",
        left: [
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_LEDGER_TOKENS,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_METRIC_TOKENS,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        right: [
          new cloudwatch.Metric({
            namespace: COST_RECONCILER_NAMESPACE,
            metricName: METRIC_TIER_B_ACTIVE,
            dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
            statistic: "Maximum",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 24,
        height: 6,
      }),
    ];

    // --- Section 4: governance -----------------------------------------------
    const governanceWidgets = [
      new cloudwatch.TextWidget({
        markdown: "## Section 4 — Governance",
        width: 24,
        height: 1,
      }),
      new cloudwatch.GraphWidget({
        title: "Off-frontier escalations (Sum, 1h) — by ProjectId",
        left: [
          new cloudwatch.Metric({
            namespace: GOVERNANCE_NAMESPACE,
            metricName: METRIC_OFF_FRONTIER_ESCALATIONS,
            statistic: "Sum",
            period: cdk.Duration.hours(1),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.AlarmStatusWidget({
        title: "Existing escalation alarm status",
        alarms: [
          cloudwatch.Alarm.fromAlarmArn(
            this,
            "OffFrontierEscalationAlarmRef",
            cdk.Arn.format(
              {
                service: "cloudwatch",
                resource: "alarm",
                resourceName: `citadel-offfrontier-escalations-${props.environment}`,
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
              },
              this,
            ),
          ),
        ],
        width: 12,
        height: 6,
      }),
    ];

    // --- Section 5: DLQ / error budget ---------------------------------------
    const dlqAndErrorBudgetWidgets = [
      new cloudwatch.TextWidget({
        markdown: "## Section 5 — DLQ / error budget",
        width: 24,
        height: 1,
      }),
      new cloudwatch.GraphWidget({
        title: "DLQ depth & oldest-message age (SEARCH, citadel-*dlq*)",
        left: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/SQS,QueueName} MetricName="ApproximateNumberOfMessagesVisible" QueueName="citadel-*dlq*"', 'Maximum', 300)`,
            usingMetrics: {},
            label: "DLQ depth",
          }),
        ],
        right: [
          new cloudwatch.MathExpression({
            expression: `SEARCH('{AWS/SQS,QueueName} MetricName="ApproximateAgeOfOldestMessage" QueueName="citadel-*dlq*"', 'Maximum', 300)`,
            usingMetrics: {},
            label: "Oldest message age",
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: "DynamoDB throttles/errors — cost ledger + key tables",
        left: [
          this.costLedgerTable.metricThrottledRequestsForOperation("Query", {
            period: cdk.Duration.minutes(5),
          }),
          this.costLedgerTable.metricSystemErrorsForOperations({
            operations: [dynamodb.Operation.QUERY, dynamodb.Operation.PUT_ITEM],
            period: cdk.Duration.minutes(5),
          }),
        ],
        width: 12,
        height: 6,
      }),
    ];

    const allPlatformHealthAlarmNames = [
      `citadel-workflow-node-failure-${props.environment}`,
      `citadel-workflow-queue-wait-${props.environment}`,
      `citadel-appsync-5xx-${props.environment}`,
      `citadel-dlq-not-empty-${props.environment}`,
      `citadel-cost-reconciler-stalled-${props.environment}`,
      `citadel-cost-drift-high-${props.environment}`,
    ];
    const alarmStatusWidget = new cloudwatch.AlarmStatusWidget({
      title: "Platform-health alarms — traffic light",
      alarms: allPlatformHealthAlarmNames.map(
        (name, i) =>
          cloudwatch.Alarm.fromAlarmArn(
            this,
            `PlatformHealthAlarmRef${i}`,
            cdk.Arn.format(
              {
                service: "cloudwatch",
                resource: "alarm",
                resourceName: name,
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
              },
              this,
            ),
          ) as cloudwatch.IAlarm,
      ),
      width: 24,
      height: 6,
    });

    // Subsystem roll-up: the composite alarms declared with the alarms below
    // (lib/slo-subsystems.ts), referenced by name like the widget above.
    const sloRollupWidget = new cloudwatch.AlarmStatusWidget({
      title: "SLO roll-up per subsystem",
      alarms: SLO_SUBSYSTEMS.map(
        (subsystem, i) =>
          cloudwatch.Alarm.fromAlarmArn(
            this,
            `SloRollupAlarmRef${i}`,
            cdk.Arn.format(
              {
                service: "cloudwatch",
                resource: "alarm",
                resourceName: sloCompositeName(subsystem, props.environment),
                arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
              },
              this,
            ),
          ) as cloudwatch.IAlarm,
      ),
      width: 24,
      height: 4,
    });

    new cloudwatch.Dashboard(this, "PlatformHealthDashboard", {
      dashboardName: this.platformHealthDashboardName,
      widgets: [
        [workflowFailuresStripWidget],
        healthStripWidgets,
        apiHealthWidgets,
        workflowHealthWidgets,
        costReconciliationWidgets,
        governanceWidgets,
        [...dlqAndErrorBudgetWidgets, alarmStatusWidget],
        [sloRollupWidget],
      ],
    });

    // --- Alarms (6 new; all -> props.alarmTopic; §3) -------------------------
    // The thresholds of A1-A4 (and A4b) are per-environment settings
    // (lib/alarm-thresholds.ts, CIT-565): a dev set and a prod set chosen by
    // environment name. Both are STARTING POINTS, not final SLOs. Tuning path
    // (docs/OBSERVABILITY.md): after 2 weeks of real traffic, pull p90/p99 of
    // NodeDurationMs/NodeQueueWaitMs and the AppSync 5XX rate from
    // CloudWatch, set thresholds to baseline x agreed-multiplier, and record
    // the change as an ADR. No threshold here is final.
    const alarmThresholds = resolveAlarmThresholds(props.environment);

    // A1 — node-failure: terminal node failures per 5m; the count that pages
    // is per environment (dev: any one; prod: three). TUNE with prod baseline.
    const nodeFailureAlarm = new cloudwatch.Alarm(this, "NodeFailureAlarm", {
      alarmName: `citadel-workflow-node-failure-${props.environment}`,
      metric: new cloudwatch.MathExpression({
        expression: nodeFailureInsightsQuery,
        usingMetrics: {},
        period: cdk.Duration.minutes(5),
      }),
      threshold: alarmThresholds.nodeFailure.threshold,
      evaluationPeriods: alarmThresholds.nodeFailure.evaluationPeriods,
      datapointsToAlarm: alarmThresholds.nodeFailure.datapointsToAlarm,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "Terminal workflow node failure detected. Runbook: open the failing " +
          "execution in the trace viewer (/traces/by-execution), check " +
          "citadel-*-dlq-* depth, inspect WorkerAgentWrapper logs.",
        "citadel-workflow-node-failure",
      ),
    });
    nodeFailureAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // A2 — queue-wait: sustained dispatch->worker-start wait (30s in both
    // sets) indicates concurrency starvation/throttling. TUNE with prod baseline.
    const queueWaitAlarm = new cloudwatch.Alarm(this, "QueueWaitAlarm", {
      alarmName: `citadel-workflow-queue-wait-${props.environment}`,
      metric: new cloudwatch.MathExpression({
        expression: `SELECT MAX("${METRIC_NODE_QUEUE_WAIT_MS}") FROM SCHEMA("${METRIC_NAMESPACE}", ${DIMENSION_WORKFLOW_ID}, ${DIMENSION_AGENT_ID})`,
        usingMetrics: {},
        period: cdk.Duration.minutes(5),
      }),
      threshold: alarmThresholds.queueWaitMs.threshold, // ms
      evaluationPeriods: alarmThresholds.queueWaitMs.evaluationPeriods,
      datapointsToAlarm: alarmThresholds.queueWaitMs.datapointsToAlarm,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "Sustained worker dispatch queue wait. Runbook: check " +
          "WorkerAgentWrapper Throttles/ConcurrentExecutions + SQS backlog; " +
          "raise reserved concurrency.",
        "citadel-workflow-queue-wait",
      ),
    });
    queueWaitAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // A3 — AppSync 5xx: a burst of server errors on the single control-plane
    // API breaks the acceptance-path chat/resolvers. Per environment; TUNE with prod baseline.
    const appSync5xxAlarm = new cloudwatch.Alarm(this, "AppSync5xxAlarm", {
      alarmName: `citadel-appsync-5xx-${props.environment}`,
      metric: new cloudwatch.Metric({
        namespace: "AWS/AppSync",
        metricName: "5XXError",
        dimensionsMap: { GraphQLAPIId: props.appSyncApiId },
        statistic: "Sum",
        period: cdk.Duration.minutes(5),
      }),
      threshold: alarmThresholds.appSync5xx.threshold,
      evaluationPeriods: alarmThresholds.appSync5xx.evaluationPeriods,
      datapointsToAlarm: alarmThresholds.appSync5xx.datapointsToAlarm,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "AppSync 5XX burst. Runbook: check resolver CloudWatch logs + " +
          "X-Ray for the failing field; check for a recent deploy.",
        "citadel-appsync-5xx",
      ),
    });
    appSync5xxAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // A4 — dlq-not-empty: any message in any DLQ means an async handler
    // exhausted retries. Any message pages in both sets.
    const dlqNotEmptyAlarm = new cloudwatch.Alarm(this, "DlqNotEmptyAlarm", {
      alarmName: `citadel-dlq-not-empty-${props.environment}`,
      metric: new cloudwatch.MathExpression({
        expression: dlqDepthSumExpression,
        usingMetrics: dlqDepthMetrics,
        period: cdk.Duration.minutes(5),
      }),
      threshold: alarmThresholds.dlqNotEmpty.threshold,
      evaluationPeriods: alarmThresholds.dlqNotEmpty.evaluationPeriods,
      datapointsToAlarm: alarmThresholds.dlqNotEmpty.datapointsToAlarm,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "A message landed in a citadel-*-dlq-*. Runbook: identify the " +
          "queue, read the message, fix the handler, redrive.",
        "citadel-dlq-not-empty",
      ),
    });
    dlqNotEmptyAlarm.addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // A4b (CIT-125 slice A) — dlq-not-empty-shared: the 7 new per-stack
    // shared async DLQs (function-level DeadLetterConfig on the 31
    // previously-unprotected EventBridge Lambda consumers). Split from A4
    // into its own MathExpression/alarm purely to stay under the
    // CloudWatch metric-math operand limit (7 + 7 = 14 would risk a single
    // expression's cap) — same threshold/comparator/action as A4.
    const sharedDlqQueueNames = [
      `citadel-arbiter-async-dlq-${props.environment}`,
      `citadel-backend-async-dlq-${props.environment}`,
      `citadel-telemetry-async-dlq-${props.environment}`,
      `citadel-governance-async-dlq-${props.environment}`,
      `citadel-registry-async-dlq-${props.environment}`,
      `citadel-projects-async-dlq-${props.environment}`,
      `citadel-services-async-dlq-${props.environment}`,
    ];
    const sharedDlqDepthMetrics: Record<string, cloudwatch.IMetric> = {};
    sharedDlqQueueNames.forEach((queueName, i) => {
      sharedDlqDepthMetrics[`sdlq${i}`] = new cloudwatch.Metric({
        namespace: "AWS/SQS",
        metricName: "ApproximateNumberOfMessagesVisible",
        dimensionsMap: { QueueName: queueName },
        statistic: "Maximum",
      });
    });
    const sharedDlqDepthSumExpression = Object.keys(sharedDlqDepthMetrics).join(
      " + ",
    );
    const dlqNotEmptySharedAlarm = new cloudwatch.Alarm(
      this,
      "DlqNotEmptySharedAlarm",
      {
        alarmName: `citadel-dlq-not-empty-shared-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression: sharedDlqDepthSumExpression,
          usingMetrics: sharedDlqDepthMetrics,
          period: cdk.Duration.minutes(5),
        }),
        threshold: alarmThresholds.dlqNotEmpty.threshold,
        evaluationPeriods: alarmThresholds.dlqNotEmpty.evaluationPeriods,
        datapointsToAlarm: alarmThresholds.dlqNotEmpty.datapointsToAlarm,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "A message landed in a shared per-stack citadel-*-async-dlq-*. " +
            "Runbook: docs/runbooks/DLQ_REDRIVE.md — identify the owning " +
            "consumer from the raw event envelope, check the per-consumer " +
            "SAFE/NEEDS-RECONCILE matrix, then redrive.",
          "citadel-dlq-not-empty-shared",
        ),
      },
    );
    dlqNotEmptySharedAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // A5 — reconciler-stalled: the hourly reconciler emits 1 datapoint per
    // run; 3 empty hours means it's broken. Absence IS the failure here, so
    // treatMissingData is BREACHING (the one deliberate exception to the
    // notBreaching default above). dev-calibrated; TUNE with prod baseline.
    const reconcilerStalledAlarm = new cloudwatch.Alarm(
      this,
      "ReconcilerStalledAlarm",
      {
        alarmName: `citadel-cost-reconciler-stalled-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: COST_RECONCILER_NAMESPACE,
          metricName: METRIC_WINDOWS_RECONCILED,
          dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
          statistic: "Sum",
          period: cdk.Duration.hours(1),
        }),
        threshold: 1, // dev-calibrated; TUNE with prod baseline
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
        alarmDescription: describeAlarm(
          "Cost-ledger reconciler has not run in 3h — absence IS the " +
            "failure. Runbook: check citadel-cost-ledger-reconciler Lambda " +
            "errors/logs and confirm the hourly schedule rule is enabled.",
          "citadel-cost-reconciler-stalled",
        ),
      },
    );
    reconcilerStalledAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // A6 — drift-high: ledger estimate vs Bedrock actual diverging >25%
    // over 3h signals stale pricing catalog / model-key mismatch.
    // dev-calibrated; TUNE with prod baseline (loose 25% to avoid noise on
    // small dev-scale token counts).
    const costDriftHighAlarm = new cloudwatch.Alarm(
      this,
      "CostDriftHighAlarm",
      {
        alarmName: `citadel-cost-drift-high-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: COST_RECONCILER_NAMESPACE,
          metricName: METRIC_ABS_ESTIMATE_DRIFT_PCT,
          dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
          statistic: "Maximum",
          period: cdk.Duration.hours(1),
        }),
        threshold: 25, // percent; dev-calibrated; TUNE with prod baseline
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Cost-ledger estimate vs Bedrock actual diverging >25% over 3h. " +
            "Runbook: verify model-catalog pricing freshness + UnmatchedLedgerModels.",
          "citadel-cost-drift-high",
        ),
      },
    );
    costDriftHighAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-816 — model-prices-stale: the daily model-catalog sync (BackendStack)
    // publishes ModelPricesRefreshed (Count: catalog rows priced from the AWS
    // Price List API) once per run that read the API and wrote the catalog. A
    // failed price step (API error, empty answer, call cap or time budget)
    // publishes nothing and leaves every price as it was, so absence IS the
    // failure: three empty one-day periods in a row, missing data BREACHING
    // (like A5). The sync runs every 24 hours, so one missed run does not page.
    const modelPricesStaleAlarm = new cloudwatch.Alarm(
      this,
      "ModelPricesStaleAlarm",
      {
        alarmName: `citadel-model-prices-stale-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: MODEL_PRICE_METRIC_NAMESPACE,
          metricName: METRIC_MODEL_PRICES_REFRESHED,
          dimensionsMap: {
            [MODEL_PRICE_METRIC_DIMENSION_ENVIRONMENT]: props.environment,
          },
          statistic: "Sum",
          period: cdk.Duration.days(1),
        }),
        threshold: 1,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
        alarmDescription: describeAlarm(
          "The daily model-catalog sync has not refreshed model prices from " +
            "the AWS Price List API for 3 days: absence IS the failure. The " +
            "last prices stay in the catalog. Read the ModelCatalogSyncFunction " +
            "log for the price step's reason (client_error, empty, call_cap, " +
            "timeout, no_region), then follow the runbook.",
          "citadel-model-prices-stale",
        ),
      },
    );
    modelPricesStaleAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // A8 — role-gate-mode-unresolved: the role gate (src/utils/role-gate-mode.ts)
    // fails closed to 'strict' when /citadel/authz/role-gate/<env> cannot be
    // read, and emits one Citadel/Authz RoleGateModeUnresolved (Count,
    // Dimensions: [{Name: Reason}]) EMF metric per unresolved read, so the
    // writes it refuses stop with no page. A metric only matches on its exact
    // dimension set and alarms cannot SEARCH(), so the three Reason values the
    // reader emits (ssm_error | invalid_value | not_configured) are summed
    // with FILL(.., 0) in one metric-math alarm. A sustained fault emits
    // about two points per minute per container (30 s retry TTL), so one
    // datapoint in a 5 minute period is enough: Sum >= 1, missing data NOT
    // breaching (a healthy gate emits nothing).
    const roleGateModeUnresolvedMetric = (reason: string) =>
      new cloudwatch.Metric({
        namespace: "Citadel/Authz",
        metricName: "RoleGateModeUnresolved",
        dimensionsMap: { Reason: reason },
        statistic: "Sum",
        period: cdk.Duration.minutes(5),
      });
    const roleGateModeUnresolvedAlarm = new cloudwatch.Alarm(
      this,
      "RoleGateModeUnresolvedAlarm",
      {
        alarmName: `citadel-role-gate-mode-unresolved-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression: "FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(not_cfg, 0)",
          usingMetrics: {
            ssm_err: roleGateModeUnresolvedMetric("ssm_error"),
            invalid: roleGateModeUnresolvedMetric("invalid_value"),
            not_cfg: roleGateModeUnresolvedMetric("not_configured"),
          },
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The role gate mode parameter /citadel/authz/role-gate/<env> " +
            "could not be read, so every gate is acting as 'strict' and " +
            "refusing writes from roles without the permission. Check that " +
            "the parameter exists, then re-put it per the role gate " +
            "section of the runbook.",
          "citadel-role-gate-mode-unresolved",
        ),
      },
    );
    roleGateModeUnresolvedAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // live-membership-mode-unresolved (N7, no letter, like the sweeper): the live-membership reader
    // (src/utils/live-membership-mode.ts) cannot read
    // /citadel/authz/live-membership/<env>, falls back to the last known good
    // value or 'shadow' (never 'strict'), and emits one Citadel/Authz
    // LiveMembershipModeUnresolved (Count, Dimensions: [{Name: Reason}]) EMF
    // metric per unresolved read. Unlike the role gate, the fallback is the
    // WEAKER mode, so a 'strict' flip silently stops applying and nothing
    // else says so: this alarm is the only signal. Same shape as A8: the three
    // Reason values the reader emits (ssm_error | invalid_value |
    // not_configured) are summed with FILL(.., 0) in one metric-math alarm,
    // Sum >= 1 over 5 minutes, missing data NOT breaching (a healthy reader
    // emits nothing), same alarm topic.
    const liveMembershipModeUnresolvedMetric = (reason: string) =>
      new cloudwatch.Metric({
        namespace: "Citadel/Authz",
        metricName: "LiveMembershipModeUnresolved",
        dimensionsMap: { Reason: reason },
        statistic: "Sum",
        period: cdk.Duration.minutes(5),
      });
    const liveMembershipModeUnresolvedAlarm = new cloudwatch.Alarm(
      this,
      "LiveMembershipModeUnresolvedAlarm",
      {
        alarmName: `citadel-live-membership-mode-unresolved-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression: "FILL(ssm_err, 0) + FILL(invalid, 0) + FILL(not_cfg, 0)",
          usingMetrics: {
            ssm_err: liveMembershipModeUnresolvedMetric("ssm_error"),
            invalid: liveMembershipModeUnresolvedMetric("invalid_value"),
            not_cfg: liveMembershipModeUnresolvedMetric("not_configured"),
          },
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The live-membership mode parameter " +
            "/citadel/authz/live-membership/<env> could not be read, so " +
            "the live-role check is acting as 'shadow' (logged, not " +
            "enforced) and a 'strict' flip has stopped applying. Check that " +
            "the parameter exists, then re-put it per the role gate section " +
            "of the runbook.",
          "citadel-live-membership-mode-unresolved",
        ),
      },
    );
    liveMembershipModeUnresolvedAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // A9 — apps-meta-reconciler: the scheduled reconciler (BackendStack,
    // every 6 hours) returns success even when it refused records or counted
    // errors, so those counts are published as Citadel/Reconciler Refused and
    // Errors (Count, Dimensions: [{Name: Environment}]) once per run. One run
    // period is the 6 hour schedule interval; Sum >= 1 in it means the last
    // run refused a record (possible forged or unstamped identity fields that
    // need a human) or hit an error. FILL(.., 0) keeps the sum defined when
    // only one of the two series has a datapoint. A run that throws publishes
    // Errors=1 before re-throwing, so it alarms too. Missing data is NOT
    // breaching: a run that never started publishes nothing, and its failed
    // event lands in citadel-backend-async-dlq (citadel-dlq-not-empty).
    const appsMetaReconcilerMetric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: METRIC_NAMESPACE_RECONCILER,
        metricName,
        dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
        statistic: "Sum",
        period: cdk.Duration.hours(6),
      });
    const appsMetaReconcilerAlarm = new cloudwatch.Alarm(
      this,
      "AppsMetaReconcilerAlarm",
      {
        alarmName: `citadel-apps-meta-reconciler-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression: "FILL(refused, 0) + FILL(errors, 0)",
          usingMetrics: {
            refused: appsMetaReconcilerMetric(METRIC_APPS_META_REFUSED),
            errors: appsMetaReconcilerMetric(METRIC_APPS_META_ERRORS),
          },
          period: cdk.Duration.hours(6),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The last apps-meta reconciler run refused one or more registry " +
            "records or counted errors. Find the refused app ids and reason " +
            "codes in the reconciler log group, then follow the runbook.",
          "citadel-apps-meta-reconciler",
        ),
      },
    );
    appsMetaReconcilerAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-602: the provisioner role sweeper (above) counts a role it could not
    // delete, or a failed listing, as ProvisionerRoleSweepErrors
    // (Citadel/Reconciler, dimension Environment) once per hourly run. Sum >= 1
    // means orphaned citadel-ds-prov-* roles are not being cleaned up. A run
    // that never starts publishes nothing (missing data is not breaching); its
    // failed event lands in citadel-telemetry-async-dlq
    // (citadel-dlq-not-empty-shared).
    const provisionerRoleSweeperAlarm = new cloudwatch.Alarm(
      this,
      "ProvisionerRoleSweeperAlarm",
      {
        alarmName: `citadel-provisioner-role-sweeper-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: METRIC_NAMESPACE_RECONCILER,
          metricName: METRIC_PROVISIONER_SWEEP_ERRORS,
          dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
          statistic: "Sum",
          period: cdk.Duration.hours(1),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The provisioner role sweeper could not delete an orphaned " +
            "citadel-ds-prov-* IAM role or could not list roles. Find the role " +
            "names in the sweeper log group, then follow the runbook.",
          "citadel-provisioner-role-sweeper",
        ),
      },
    );
    provisionerRoleSweeperAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-647: deploy.sh publishes Citadel/Deploy SmokeFailed (dimension
    // Environment) after every post-deploy smoke that ran: 1 failed, 0 passed.
    // Maximum >= 1 in one 5 minute period means the last deploy's smoke
    // failed, so the stacks are deployed but not verified. A failed probe
    // otherwise reaches only the person running deploy.sh (the Deploy
    // workflow is disabled). Missing data is NOT breaching: no deploy means no
    // datapoint, and the alarm returns to OK once the period passes. The
    // publish is best effort, so a deploy that could not publish raises
    // nothing; its non-zero exit is still the primary signal.
    const deploySmokeFailedAlarm = new cloudwatch.Alarm(
      this,
      "DeploySmokeFailedAlarm",
      {
        alarmName: `citadel-deploy-smoke-failed-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: METRIC_NAMESPACE_DEPLOY,
          metricName: METRIC_DEPLOY_SMOKE_FAILED,
          dimensionsMap: { [DIMENSION_ENVIRONMENT]: props.environment },
          statistic: "Maximum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The post-deploy smoke failed after the last deploy: the stacks " +
            "are deployed but not verified. Read deployment-smoke-report.json " +
            "from the run, then fix forward or roll back per the runbook.",
          "citadel-deploy-smoke-failed",
        ),
      },
    );
    deploySmokeFailedAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-657 (PR 2): a platform admin used another organisation's data for a
    // WRITE. utils/platform-admin-audit.ts emits one Citadel/Authz
    // PlatformAdminCrossOrgAccess (Count) per use under the dimension sets
    // [Site, Access] and [Access]; this alarm reads the Access-only set with
    // Access=write, so one alarm sums every site (an alarm cannot SEARCH).
    // Reads are audited in the metric and the log and do not page. Sum >= 1 in
    // one 5 minute period; missing data is NOT breaching (a platform where no
    // admin writes across organisations emits nothing).
    const platformAdminCrossOrgWriteAlarm = new cloudwatch.Alarm(
      this,
      "PlatformAdminCrossOrgWriteAlarm",
      {
        alarmName: `citadel-platform-admin-cross-org-write-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: METRIC_NAMESPACE_AUTHZ,
          metricName: METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS,
          dimensionsMap: { [DIMENSION_ACCESS]: "write" },
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "A platform admin changed data of another organisation. Find the " +
            "Site, the caller's and the target's organisation in the " +
            "platform_admin_cross_org_access log lines, then follow the " +
            "runbook.",
          "citadel-platform-admin-cross-org-write",
        ),
      },
    );
    platformAdminCrossOrgWriteAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-734: release-dispatch-would-block. The release gate runs in its own
    // mode (/citadel/governance/release-gate/<env>, seeded shadow outside
    // production). In shadow it dispatches anyway and emits one
    // ReleaseDispatchWouldBlock (Count) per dispatch that strict would have
    // refused. The arbiter writes the per-workflow series
    // [ReleaseDispatchMode, WorkflowId] and, for each would-block, one more
    // datapoint on [ReleaseDispatchMode] alone. A metric only matches on its
    // exact dimension set and an alarm cannot SEARCH(), so this alarm sums the
    // mode-only series of the two modes that emit it (shadow, and permissive,
    // which would-blocks informationally). It is the signal that strict would
    // refuse live traffic: Sum >= 1 in 15 minutes; missing data is NOT
    // breaching (a gate in strict, or a platform with no dispatch, emits
    // nothing). The operator reads the per-workflow series, then flips the
    // parameter to strict (docs/RELEASE_RUNBOOK.md).
    const releaseDispatchWouldBlockMetric = (mode: string) =>
      new cloudwatch.Metric({
        namespace: METRIC_NAMESPACE,
        metricName: METRIC_RELEASE_DISPATCH_WOULD_BLOCK,
        dimensionsMap: { [DIMENSION_RELEASE_MODE]: mode },
        statistic: "Sum",
        period: cdk.Duration.minutes(15),
      });
    const releaseDispatchWouldBlockAlarm = new cloudwatch.Alarm(
      this,
      "ReleaseDispatchWouldBlockAlarm",
      {
        alarmName: `citadel-release-dispatch-would-block-${props.environment}`,
        metric: new cloudwatch.MathExpression({
          expression: "FILL(shadow, 0) + FILL(permissive, 0)",
          usingMetrics: {
            shadow: releaseDispatchWouldBlockMetric("shadow"),
            permissive: releaseDispatchWouldBlockMetric("permissive"),
          },
          period: cdk.Duration.minutes(15),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "The release gate is not strict and an agent was dispatched that " +
            "strict would have refused (no release pointer, or a failed " +
            "pointer lookup). Read ReleaseDispatchWouldBlock by WorkflowId, " +
            "cut and promote releases for the agents that must run, then " +
            "flip /citadel/governance/release-gate/<env> to strict.",
          "citadel-release-dispatch-would-block",
        ),
      },
    );
    releaseDispatchWouldBlockAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-697: separation-of-duties-would-block. The rule that the requester of
    // an execution specification, or the author of a release, may not approve
    // it runs in its own mode (/citadel/governance/separation-of-duties/<env>,
    // seeded shadow outside production). In shadow and permissive the approval
    // goes through and utils/separation-of-duties.ts emits one Citadel/Authz
    // SeparationOfDutiesWouldBlock (Count) under the dimension sets [Path] and
    // []. This alarm reads the dimension-less set, so one alarm sums both
    // paths (an alarm matches one exact dimension set and cannot SEARCH).
    // Sum >= 1 in 15 minutes; missing data is NOT breaching (strict, or a
    // platform where nobody approves their own work, emits nothing). The
    // operator reads the per-Path series and the log lines, then flips the
    // parameter to strict (docs/APPROVAL_GATING.md).
    const separationOfDutiesWouldBlockAlarm = new cloudwatch.Alarm(
      this,
      "SeparationOfDutiesWouldBlockAlarm",
      {
        alarmName: `citadel-separation-of-duties-would-block-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: METRIC_NAMESPACE_AUTHZ,
          metricName: METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK,
          statistic: "Sum",
          period: cdk.Duration.minutes(15),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "Separation of duties is not strict and someone approved an " +
            "execution specification they requested, or a release they " +
            "authored, that strict would have refused. Read the " +
            "separation_of_duties_would_block log lines and the Path series " +
            "of SeparationOfDutiesWouldBlock, then flip " +
            "/citadel/governance/separation-of-duties/<env> to strict once " +
            "each approving organisation has a second approver.",
          "citadel-separation-of-duties-would-block",
        ),
      },
    );
    separationOfDutiesWouldBlockAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // CIT-698: a governance-ledger write failed. A human decision (a publish,
    // an approval, a mode change) is recorded in the ledger; when the row
    // cannot be written the decision is refused (or, for the registry
    // transition, left with only its pending row). utils/governance-ledger-
    // writer.ts emits one Citadel/Governance LedgerWriteError (Count) per
    // LedgerWriteError under the dimension sets [Scope] and []; this alarm
    // reads the dimension-less set, so one alarm sums every scope (an alarm
    // cannot SEARCH). Sum >= 1 in one 5 minute period; missing data is NOT
    // breaching (a platform with no failed ledger write emits nothing).
    const ledgerWriteErrorAlarm = new cloudwatch.Alarm(
      this,
      "LedgerWriteErrorAlarm",
      {
        alarmName: `citadel-ledger-write-error-${props.environment}`,
        metric: new cloudwatch.Metric({
          namespace: METRIC_NAMESPACE_GOVERNANCE,
          metricName: METRIC_LEDGER_WRITE_ERROR,
          statistic: "Sum",
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: describeAlarm(
          "A governance-ledger audit row could not be written, so a human " +
            "decision was refused or is recorded only by its pending row. " +
            "Find the scope in the LedgerWriteError metric and the error in " +
            "the resolver log, then follow the runbook.",
          "citadel-ledger-write-error",
        ),
      },
    );
    ledgerWriteErrorAlarm.addAlarmAction(
      new cw_actions.SnsAction(props.alarmTopic),
    );

    // --- SLO composite alarms (CIT-565) -------------------------------------
    // One composite per subsystem (lib/slo-subsystems.ts), in ALARM while any
    // member is. They roll up state for the dashboard and the console and add
    // no action: every member already notifies props.alarmTopic, so a second
    // notification per incident would be noise. A composite that pages
    // differently from its members needs a second topic (a separate decision,
    // docs/adr/0001-per-environment-alarm-thresholds.md).
    const sloAlarmByName: Record<string, cloudwatch.IAlarm> = {
      "citadel-workflow-node-failure": nodeFailureAlarm,
      "citadel-workflow-queue-wait": queueWaitAlarm,
      "citadel-dlq-not-empty": dlqNotEmptyAlarm,
      "citadel-dlq-not-empty-shared": dlqNotEmptySharedAlarm,
      "citadel-appsync-5xx": appSync5xxAlarm,
      "citadel-apps-meta-reconciler": appsMetaReconcilerAlarm,
      "citadel-provisioner-role-sweeper": provisionerRoleSweeperAlarm,
      "citadel-deploy-smoke-failed": deploySmokeFailedAlarm,
      "citadel-cost-reconciler-stalled": reconcilerStalledAlarm,
      "citadel-cost-drift-high": costDriftHighAlarm,
      "citadel-model-prices-stale": modelPricesStaleAlarm,
      "citadel-eval-drift": evalDriftAlarm,
      "citadel-role-gate-mode-unresolved": roleGateModeUnresolvedAlarm,
      "citadel-live-membership-mode-unresolved":
        liveMembershipModeUnresolvedAlarm,
      "citadel-platform-admin-cross-org-write": platformAdminCrossOrgWriteAlarm,
      "citadel-release-dispatch-would-block": releaseDispatchWouldBlockAlarm,
      "citadel-separation-of-duties-would-block":
        separationOfDutiesWouldBlockAlarm,
      "citadel-ledger-write-error": ledgerWriteErrorAlarm,
    };
    for (const subsystem of SLO_SUBSYSTEMS) {
      const members = subsystem.alarms.map((name) => {
        const member = sloAlarmByName[name];
        if (!member) {
          throw new Error(
            `SLO subsystem '${subsystem.id}' names unknown alarm '${name}'`,
          );
        }
        return cloudwatch.AlarmRule.fromAlarm(
          member,
          cloudwatch.AlarmState.ALARM,
        );
      });
      new cloudwatch.CompositeAlarm(
        this,
        `Slo${subsystem.id[0].toUpperCase()}${subsystem.id.slice(1)}CompositeAlarm`,
        {
          compositeAlarmName: sloCompositeName(subsystem, props.environment),
          alarmRule: cloudwatch.AlarmRule.anyOf(...members),
          alarmDescription: describeAlarm(
            `${subsystem.title}: at least one member SLO alarm is in ALARM. ` +
              "Roll-up only, it does not notify; open the member alarms.",
            "citadel-slo-subsystem-alarms",
          ),
        },
      );
    }

    // Platform Health Resolver — admin-only, read-only
    // Query.getPlatformAlarms (board task 4cc234d1, moved here from
    // BackendStack to satisfy the backend-stack-split removals-only
    // policy). Surfaces the state of THIS stack's own citadel-* CloudWatch
    // alarms (DlqNotEmptyAlarm, DlqNotEmptySharedAlarm, and sibling SLO
    // alarms declared above) — this construct creates no new alarms. A
    // dedicated small Lambda rather than an existing resolver, for the
    // same least-privilege rationale as the original BackendStack
    // construct. AppSync data-source/resolver attachment happens in
    // BackendStack (addPlatformHealthResolver, called from bin/app.ts)
    // because BackendStack — not this stack — holds the real appSyncApi
    // L2 construct, same cross-stack pattern as
    // evalSamplingConfigResolverFunction above (decision d36fbbf7).
    this.platformHealthResolverFunction = new lambda.Function(
      this,
      "PlatformHealthResolverFunction",
      {
        functionName: `citadel-platform-health-resolver-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "platform-health-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          ALARM_NAME_PREFIX: "citadel-",
          ENVIRONMENT: props.environment,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "PlatformHealthResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );
    // cloudwatch:DescribeAlarms does not support resource-level permissions
    // (IAM: CloudWatch alarms are not ARN-scopable for Describe* actions).
    // Resource "*" is the only valid grant; reads are further narrowed at
    // call time by AlarmNamePrefix=ALARM_NAME_PREFIX ("citadel-"). No
    // sqs:GetQueueAttributes grant is added — queueDepth/queueName are
    // derived from the alarm's own Dimensions/StateReasonData, keeping this
    // function's role to a single read action. Identical IAM statement to
    // the original BackendStack construct (board task 4cc234d1).
    this.platformHealthResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:DescribeAlarms"],
        resources: ["*"],
      }),
    );
  }
}
