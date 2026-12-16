/**
 * RegistryStack — backend-stack-split phase 2 (decision 30e6d067).
 *
 * Moves the registry / agent-import / fabricator-request / fabricator-queue
 * / fabrication-event / app-CRUD-and-api-key domain out of BackendStack into
 * its own satellite stack. Follows the ProjectsStack (phase 1) / governance-
 * stack.ts precedent exactly: L1 `CfnDataSource` + `CfnResolver` attached to
 * BackendStack's AppSync API via `props.appSyncApi.apiId` (a string token),
 * each with its own `appsync.amazonaws.com`-assumable IAM role +
 * `grantInvoke`. This avoids stamping this stack's Lambda ARNs into
 * BackendStack's template, which would create a BackendStack ->
 * RegistryStack dependency edge and complete a cycle with RegistryStack ->
 * BackendStack (via the appSyncApi prop).
 *
 * functionName pinning is dropped on every moved Lambda EXCEPT
 * registryAgentRecordResolverFunction, which keeps its deterministic name
 * (`citadel-registry-agent-record-resolver-<env>`) in the pre-split
 * baseline — CFN auto-names the rest, and every invocation happens via
 * in-stack grantInvoke, never by name, so this is safe. Because the phase-1
 * design DROPS functionName pinning specifically to eliminate the
 * name-collision + delete-before-create ordering hazard, and this one
 * function IS deterministically named in the baseline, ordering here still
 * relies on `addDependency(backendStack)` in bin/app.ts (resolver-field-
 * uniqueness) PLUS the backend UPDATE_COMPLETE (name released) happening
 * before this stack's CREATE_COMPLETE — the same two-command ordering
 * discipline documented in bin/app.ts and the split-gates runbook. No other
 * moved Lambda in this stack is deterministically named.
 *
 * AgentCoreRegistry (the custom resource that provisions the external
 * bedrock-agentcore registry) STAYS in BackendStack; registryArn/registryId
 * are threaded into this stack as props (GetAtt string tokens — pinned via
 * BackendStack's existing auto-exports, not new ones).
 *
 * EXCLUSIONS (documented, not moved):
 * - agent-config-resolver / agent-config-lambda-data-source: inventory
 *   groups this under domain (a), but it was NOT named in this phase's
 *   binding scope list and several OTHER unmoved fields (ListAgentConfigs,
 *   GetAgentConfig, CreateAgentConfig, UpdateAgentConfig, DeleteAgentConfig,
 *   PublishAgentManifest, SearchAgentConfigs, SyncModelCatalog-adjacent
 *   modelConfig fields) still live on it in BackendStack. Moving it without
 *   an explicit instruction risks silently relocating fields outside the
 *   requested scope. Left in BackendStack for a future phase.
 * - gateway-registration-handler: inventory groups this under domain (c)
 *   (datastores+integrations+tools), tightly coupled to
 *   integrationResolverFunction/integrationsTable (also domain (c), not
 *   moved this phase) via shared IDEMPOTENCY_TABLE wiring and adjacent IAM
 *   grants. The task's own scope note only says "if inventory groups it
 *   here" — it does not. Left in BackendStack.
 * - publishApp / unpublishApp resolvers (PublishHandlerLambdaDataSource):
 *   these resolvers' DataSource targets `citadel-app-publish-handler-<env>`,
 *   a Lambda OWNED BY GatewayStack, imported into BackendStack by
 *   deterministic ARN via the public `addPublishHandlerResolvers()` method
 *   (called from bin/app.ts strictly AFTER GatewayStack is instantiated).
 *   Moving these two resolvers into RegistryStack would require importing
 *   a GatewayStack-owned function ARN into RegistryStack, i.e. a
 *   RegistryStack -> GatewayStack dependency edge. GatewayStack currently
 *   has no dependency on RegistryStack (or BackendStack beyond
 *   apps/bus/idempotency table props), so this edge would be acyclic in
 *   principle — but `addPublishHandlerResolvers` is invoked imperatively
 *   from bin/app.ts on the BackendStack instance specifically because the
 *   resolver's OWNING stack must exist before the gateway fn ARN is known
 *   at that call site's position in the deploy graph, and duplicating that
 *   call against a second stack would double-attach `publishApp`/
 *   `unpublishApp` (CFN-forbidden, rail 3). Kept in BackendStack as a
 *   documented exclusion — the acyclic-but-not-worth-the-churn option.
 *
 * The DynamoDB tables (Apps, Workflows, AgentConfig, ModelCatalog,
 * Idempotency) and the AgentCoreRegistry custom resource remain in
 * BackendStack and are passed in as props — moving them would trigger
 * recreation, which is unsafe. agentConfigTable is read-only here (the
 * unmoved agent-config-resolver still owns read/write).
 *
 * Contract:
 * Inputs (props): appSyncApi, agentEventBus, appsTable, workflowsTable,
 *                  agentConfigTable, modelCatalogTable, idempotencyTable,
 *                  userPool, registryArn, registryId, adrsTable,
 *                  environment, account/region (via cdk.Stack).
 * Outputs: none — this satellite is invoke-only from AppSync; no other
 *          stack imports anything from it.
 */
import * as cdk from "aws-cdk-lib";
import * as appsync from "aws-cdk-lib/aws-appsync";
// Cfn L1 AppSync constructs — used cross-stack to avoid creating data
// sources in the API owner's stack (see governance-stack.ts / projects-
// stack.ts for the same pattern).
import { aws_appsync as appsyncCfn } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { buildImportDiscoveryPolicy } from "../src/utils/agent-import-policy";
import { importInvokeLegacyCutoffEnv } from "./import-invoke-legacy-cutoff";
import { publishCrossAccountHop } from "./cross-account-hops";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import {
  grantRoleGateModeRead,
  roleGateModeEnvironment,
} from "./role-gate-mode";
import { REGISTRY_GENERATION } from "./registry-generation";
import {
  grantLiveRoleRead,
  liveMembershipParameterName,
  wireLiveMembershipReads,
} from "./live-membership";
import { LAMBDA_ARCHITECTURE, NODE_RUNTIME } from "./runtime-constants";
import {
  boundaryEnvironment,
  roleMintingStatements,
} from "./permissions-boundaries";
import { USER_SUB_INVALIDATION_FILTER_VTL } from "./subscription-invalidation";

export interface RegistryStackProps extends cdk.StackProps {
  environment: string;
  /**
   * Role of the agent message handler, trusted by the invoke role of every
   * approved platform-account import (CIT-218). Optional so stack fixtures
   * that predate it keep synthesizing; bin/app.ts always passes it.
   */
  agentMessageHandlerRoleArn?: string;
  appSyncApi: appsync.GraphqlApi;
  agentEventBus: events.IEventBus;
  appsTable: dynamodb.ITable;
  workflowsTable: dynamodb.ITable;
  /** Read-only here; the unmoved agent-config-resolver in BackendStack owns read/write. */
  agentConfigTable: dynamodb.ITable;
  /** Read-only here (per-agent-binding modelOverride catalog validation). */
  modelCatalogTable: dynamodb.ITable;
  idempotencyTable: dynamodb.ITable;
  userPool: cognito.IUserPool;
  /** Write-only ADR creation for the import resolver's system-generated ADR. */
  adrsTable: dynamodb.ITable;
  /** Tag-policy enforcement: read-only access to the organisations table. */
  organisationTable: dynamodb.ITable;
  /**
   * Read-only here: createApp/updateApp load the project named by a
   * caller-supplied sourceProjectId (assertProjectAccess) to confirm it
   * belongs to the caller's organisation before storing it on the app.
   */
  projectsTable: dynamodb.ITable;
  /** Live membership check (CIT-463) for the fabrication-event subscription authorizer. */
  userOrgMembershipTable: dynamodb.ITable;
  /**
   * Query-only here, on the WorkflowIndex GSI: deleteApp counts executions of
   * the app's workflows that are still running, to warn the caller. Optional
   * so stack fixtures that predate it keep synthesizing; bin/app.ts always
   * passes it. Unset, the function reports that it could not check.
   */
  executionsTable?: dynamodb.ITable;
}

export class RegistryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: RegistryStackProps) {
    super(scope, id, props);
    wireLiveMembershipReads(this, props.environment);

    const registryId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/id`,
    );
    const registryArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/arn`,
    );

    // These literals match the CDK L2 defaults for
    // appsync.MappingTemplate.lambdaRequest() / lambdaResult() exactly
    // (single-line JSON, default payload `$util.toJson($ctx)`) — verified
    // against node_modules/aws-cdk-lib/aws-appsync/lib/mapping-template.js
    // — so the moved resolvers' behavior (rail 7) byte-matches the
    // pre-split baseline. Identical to projects-stack.ts.
    const LAMBDA_REQUEST_MAPPING = `{"version": "2017-02-28", "operation": "Invoke", "payload": $util.toJson($ctx)}`;
    const LAMBDA_RESPONSE_MAPPING = `$util.toJson($ctx.result)`;

    // Same deterministic formula as backend-stack.ts's gatewayIdParamName
    // local const — a pure string, not a cross-stack reference. The SSM
    // parameter itself is owned/written by ServicesStack; read here via
    // ssm:GetParameter by name (same no-cross-ref mechanism as
    // gateway-registration-handler), never resolved at synth time.
    const gatewayIdParamName = `/citadel/gateway-id-${props.environment}`;

    /** Registers an appsync.amazonaws.com-assumable role + CfnDataSource for one Lambda. */
    const makeLambdaDataSource = (
      logicalPrefix: string,
      fn: lambda.IFunction,
    ): appsyncCfn.CfnDataSource => {
      const role = new iam.Role(this, `${logicalPrefix}DataSourceRole`, {
        assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com"),
      });
      fn.grantInvoke(role);
      return new appsyncCfn.CfnDataSource(
        this,
        `${logicalPrefix}LambdaDataSource`,
        {
          apiId: props.appSyncApi.apiId,
          name: `${logicalPrefix}LambdaDataSource`,
          type: "AWS_LAMBDA",
          serviceRoleArn: role.roleArn,
          lambdaConfig: { lambdaFunctionArn: fn.functionArn },
        },
      );
    };

    const makeResolver = (
      logicalId: string,
      typeName: string,
      fieldName: string,
      dataSource: appsyncCfn.CfnDataSource,
    ): appsyncCfn.CfnResolver => {
      const resolver = new appsyncCfn.CfnResolver(this, logicalId, {
        apiId: props.appSyncApi.apiId,
        typeName,
        fieldName,
        dataSourceName: dataSource.attrName,
        requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
        responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
      });
      resolver.addResourceDependency(dataSource);
      return resolver;
    };

    // ============================================================
    // Registry Sync (EventBridge-driven, no resolver)
    // ============================================================

    const registrySyncRule = new events.Rule(this, "RegistrySyncRule", {
      ruleName: `citadel-registry-sync-${props.environment}`,
      description:
        "Captures agent-registry resource changes (registry + record lifecycle) for DynamoDB cache sync",
      eventPattern: {
        // GA namespace migration: event source moved from
        // 'aws.bedrock-agentcore' to 'aws.agent-registry'. Detail types per
        // the agent-registry GA FAQ — registry lifecycle ('Registry Ready',
        // etc.) plus every record lifecycle detail type (incl. 'Pending
        // Approval' and the new GA additions). Matched by source +
        // detail.registryId only (no detailType filter) so any current or
        // future record/registry detail type the FAQ adds is accepted
        // without another CDK change — registry-sync.ts narrows further.
        source: ["aws.agent-registry"],
        detail: {
          registryId: [registryId],
        },
      },
    });

    const registrySyncDlq = new cdk.aws_sqs.Queue(this, "RegistrySyncDLQ", {
      queueName: `citadel-registry-sync-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    // --- Shared per-stack async DLQ (CIT-125 slice A) ----------------------
    // Function-level Lambda DeadLetterConfig, matching governance-notifier's
    // established shape — catches handler-throw drops that Lambda's
    // internal async retry exhausts, which an EventBridge target-level DLQ
    // cannot see. Every consumer Lambda defined in THIS stack sets
    // `deadLetterQueue: registryAsyncDlq` (registrySyncLambda above keeps
    // its own dedicated registrySyncDlq — unchanged). Both
    // agentImportManifestResultHandler and fabricationEventHandlerFunction
    // are MOVED lambdas (rail-6 subjects): the new sqs:SendMessage grant
    // this DLQ implies must be allowlisted in move-manifest.ts's
    // ALLOWED_SATELLITE_ADDED_STATEMENTS or rail 6 flags it as an
    // unauthorized privilege broadening vs the backend baseline.
    const registryAsyncDlq = new cdk.aws_sqs.Queue(this, "RegistryAsyncDlq", {
      queueName: `citadel-registry-async-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    const registrySyncLambda = new lambda.Function(this, "RegistrySyncLambda", {
      runtime: NODE_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "registry-sync.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      environment: {
        AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
        TOOLS_CONFIG_TABLE: `citadel-tools-${props.environment}`,
        REGISTRY_ID: registryId,
        REGISTRY_GENERATION,
        // finding (sync-diag-2026-09-26): DLQ_URL was never set, so every
        // handler-thrown error (malformed/unknown-record events, DynamoDB
        // write failures) failed sendToDlq with QueueDoesNotExist instead of
        // landing in the existing registrySyncDlq target-level queue.
        DLQ_URL: registrySyncDlq.queueUrl,
      },
      timeout: cdk.Duration.seconds(30),
      logGroup: new logs.LogGroup(this, "RegistrySyncLambdaLogs", {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    props.agentConfigTable.grantReadWriteData(registrySyncLambda);
    registrySyncLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          // finding (bug #199): the GA sync path added an UpdateItem-based
          // merge-upsert (handleGaUpsert) that runs for BOTH agent and tool
          // records, but this tools-table grant was never updated to match
          // the agents table's grantReadWriteData action set — every
          // tool-record GA event dead-lettered with AccessDenied.
          "dynamodb:UpdateItem",
        ],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-tools-${props.environment}`,
        ],
      }),
    );
    registrySyncLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "agent-registry:CreateRegistryRecord",
          "agent-registry:UpdateRegistryRecord",
          "agent-registry:UpdateRegistryRecordStatus",
          "agent-registry:DeleteRegistryRecord",
          "agent-registry:GetRegistryRecord",
          "agent-registry:ListRegistryRecords",
        ],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );
    registrySyncDlq.grantSendMessages(registrySyncLambda);

    // finding (production evidence, 2026-11-20T05:27Z): the sync role
    // lacked cloudwatch:PutMetricData, so emitSyncFailureMetric()'s
    // PutMetricDataCommand (Namespace: "RegistrySync" — see registry-sync.ts)
    // logged AccessDenied on every DLQ-routed failure instead of landing the
    // SyncFailure metric alarms depend on. PutMetricData has no ARN (it is
    // not resource-scopable: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatch.html),
    // so Resource must be "*"; the condition narrows the grant to only the
    // namespaces this handler actually writes. registry-sync.ts has a
    // second PutMetricDataCommand call site (emitNameKeyCollisionMetric,
    // Namespace: "Citadel/RegistrySync") that was still denied under the
    // single-namespace condition — StringEquals accepts a list, which
    // CloudFormation evaluates as a logical OR, so both namespaces are
    // covered and no other namespace is allowed.
    registrySyncLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": ["RegistrySync", "Citadel/RegistrySync"],
          },
        },
      }),
    );

    registrySyncRule.addTarget(
      new targets.LambdaFunction(registrySyncLambda, {
        deadLetterQueue: registrySyncDlq,
        retryAttempts: 2,
      }),
    );

    // ============================================================
    // Agent Import Resolver + Manifest Result Handler
    // ============================================================

    const agentImportResolverFunction = new lambda.Function(
      this,
      "AgentImportResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "agent-import-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          REGISTRY_ENABLED: "true",
          REGISTRY_ID: registryId,
          REGISTRY_GENERATION,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          AUTHORITY_UNITS_TABLE: `citadel-authority-units-${props.environment}`,
          ACCOUNT_ID: this.account,
          // CIT-218: PolicyManager sets this boundary on the citadel-imp-* role
          // it mints for an approved platform-account import, and the message
          // handler (which invokes imports) is trusted by every such role.
          ...boundaryEnvironment(["import"], this.account, props.environment),
          ...(props.agentMessageHandlerRoleArn
            ? {
                IMPORT_INVOKE_TRUSTED_ROLE_ARNS:
                  props.agentMessageHandlerRoleArn,
              }
            : {}),
          FABRICATOR_QUEUE_URL: `https://sqs.${this.region}.amazonaws.com/${this.account}/citadel-fabricator-queue-${props.environment}`,
          ADRS_TABLE: props.adrsTable.tableName,
          GATEWAY_ID_PARAM: `/citadel/gateway-id-${props.environment}`,
          // Tag-policy enforcement: reads the caller's organisation policy row
          // and the governance enforcement mode.
          ORGANIZATIONS_TABLE: props.organisationTable.tableName,
          // Platform-admin write confinement (CIT-657 PR 6): the import
          // write sites read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) when an admin writes to another
          // organisation's import. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
          // Legacy window for the test-invoke / probe adapter path
          // (utils/import-invoke-identity.ts); unset by default.
          ...importInvokeLegacyCutoffEnv(this),
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "AgentImportResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    props.agentEventBus.grantPutEventsTo(agentImportResolverFunction);
    // Platform-admin write confinement (CIT-657 PR 6): read the role-gate
    // mode parameter only.
    grantRoleGateModeRead(agentImportResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    // Cross-account hops this function runs: each assumes a customer role with
    // the organisation's external id, so its role is a trust policy principal.
    for (const hop of [
      "import-test",
      "import-discover",
      "import-describe",
      "import-propose",
    ] as const) {
      publishCrossAccountHop(
        this,
        props.environment,
        hop,
        agentImportResolverFunction,
      );
    }

    // SECURITY DISSENT VERBATIM CLAUSE: these Secrets Manager + STS
    // statements MUST remain byte-identical to the pre-split baseline
    // (backend-stack.ts AgentImportResolverFunction grants) — not merely a
    // subset. Rail 6 (IAM equivalence) checks subset-or-equal by design, so
    // a subset would pass the rail but silently under-provision the moved
    // function at runtime (e.g. dropped TagResource) without failing CI.
    // Reproduced verbatim, action-for-action, resource-for-resource:
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-authority-units-${props.environment}`,
        ],
      }),
    );
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "secretsmanager:CreateSecret",
          "secretsmanager:PutSecretValue",
          "secretsmanager:TagResource",
        ],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:/citadel/agents/*`,
        ],
      }),
    );
    // Invoke grants for imported agents (CIT-218). The resolver holds NO invoke
    // action of its own: the account-wide allows on function:*, execute-api:*,
    // runtime/* and agent-alias/* (and the Project=Citadel deny that narrowed
    // them) are gone. An approved platform-account import is invoked under its
    // own citadel-imp-<id> role, minted when the record is written and scoped
    // to that one target; a test or probe mints a short-lived one. The role may
    // be created only under the import permissions boundary, which allows the
    // three invoke actions in this account and denies Project=Citadel
    // resources. Cross-account targets are reached by assuming the operator's
    // role (the sts:AssumeRole statement below).
    for (const statement of roleMintingStatements({
      family: "import",
      account: this.account,
      environment: props.environment,
      managementActions: [
        "iam:DeleteRole",
        "iam:GetRole",
        "iam:DeleteRolePolicy",
        "iam:TagRole",
      ],
    })) {
      agentImportResolverFunction.addToRolePolicy(statement);
    }
    // The resolver assumes the roles it mints (test and probe) and nothing
    // else of this family; the same-account assume needs no external id.
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/citadel-imp-*`],
      }),
    );
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:/citadel/agents/*`,
        ],
      }),
    );
    // Cross-account trust-path assume. Resource stays wildcard (imported
    // agents live in arbitrary accounts) but the Null condition ensures
    // callers MUST supply an STS ExternalId — an assume without one is
    // denied at the IAM layer, defence-in-depth alongside the runtime
    // validation in agent-import-resolver.ts.
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::*:role/*"],
        conditions: {
          Null: { "sts:ExternalId": "false" },
        },
      }),
    );
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:SendMessage"],
        resources: [
          `arn:aws:sqs:${this.region}:${this.account}:citadel-fabricator-queue-${props.environment}`,
        ],
      }),
    );

    // Same DynamoDB + Registry grants as agent-config-resolver (baseline:
    // the import resolver reuses RegistryService). The baseline backend-
    // stack.ts grants this Registry CRUD action set TWICE (once near the
    // function's construction, once again later in the constructor) —
    // functionally idempotent (IAM policy statements dedupe), reproduced
    // ONCE here since a second identical addToRolePolicy call is a no-op
    // for the synthesized policy document.
    props.agentConfigTable.grantReadWriteData(agentImportResolverFunction);
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "agent-registry:CreateRegistryRecord",
          "agent-registry:UpdateRegistryRecord",
          "agent-registry:UpdateRegistryRecordStatus",
          "agent-registry:SubmitRegistryRecordForApproval",
          "agent-registry:DeleteRegistryRecord",
          "agent-registry:GetRegistryRecord",
          "agent-registry:ListRegistryRecords",
        ],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );

    // Read-only discovery permissions for discoverAgents/describeAgentCandidate
    // (buildImportDiscoveryPolicy — single source of truth for the List/
    // Describe/Get actions across the phase-1 substrates). Reproduced
    // verbatim from the baseline.
    for (const statement of buildImportDiscoveryPolicy().Statement) {
      agentImportResolverFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: statement.Action,
          resources: statement.Resource,
        }),
      );
    }

    // US-IMP-018/019/020 companion ELBv2 Describe actions (ECS/EKS/EC2
    // endpoint-resolution discovery substrates). Verbatim from baseline.
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "elasticloadbalancing:DescribeTargetGroups",
          "elasticloadbalancing:DescribeTargetHealth",
          "elasticloadbalancing:DescribeLoadBalancers",
          "elasticloadbalancing:DescribeTags",
        ],
        resources: ["*"],
      }),
    );

    // US-IMP-031: MCP Gateway publish/unpublish (publishImportToGateway /
    // unpublishImportFromGateway). Verbatim from baseline: gateway-target
    // create/delete + API-key credential-provider lifecycle (scoped to the
    // integration-* provider namespace) + read of the gateway-id SSM
    // parameter owned by ServicesStack (deterministic name, no cross-stack
    // construct import — same no-cross-ref mechanism as
    // gateway-registration-handler).
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "bedrock-agentcore:CreateGatewayTarget",
          "bedrock-agentcore:DeleteGatewayTarget",
        ],
        resources: [
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:gateway/*`,
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:gateway/*/target/*`,
        ],
      }),
    );
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "bedrock-agentcore:CreateApiKeyCredentialProvider",
          "bedrock-agentcore:UpdateApiKeyCredentialProvider",
          "bedrock-agentcore:DeleteApiKeyCredentialProvider",
        ],
        resources: [
          `arn:aws:bedrock-agentcore:${this.region}:${this.account}:credential-provider/integration-*`,
        ],
      }),
    );
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter${gatewayIdParamName}`,
        ],
      }),
    );

    // Write-only ADR creation for the import resolver's system-generated ADR
    // keyed to the synthetic GLOBAL import project (createADR -> PutItem,
    // never read). Verbatim from baseline.
    props.adrsTable.grantWriteData(agentImportResolverFunction);

    // Tag-policy enforcement: read-only access to the organisations table.
    props.organisationTable.grantReadData(agentImportResolverFunction);
    // Tag-policy enforcement: governance enforcement mode (same SSM grant
    // shape as app-publish-handler in gateway-stack.ts).
    agentImportResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    const agentImportManifestResultHandler = new lambda.Function(
      this,
      "AgentImportManifestResultHandler",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "agent-import-manifest-result-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          REGISTRY_ENABLED: "true",
          REGISTRY_ID: registryId,
          REGISTRY_GENERATION,
          IDEMPOTENCY_TABLE: props.idempotencyTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "AgentImportManifestResultHandlerLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
        deadLetterQueueEnabled: true,
        deadLetterQueue: registryAsyncDlq,
      },
    );

    props.idempotencyTable.grantReadWriteData(agentImportManifestResultHandler);
    agentImportManifestResultHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "agent-registry:GetRegistryRecord",
          "agent-registry:UpdateRegistryRecord",
        ],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );

    const agentImportManifestResultRule = new events.Rule(
      this,
      "AgentImportManifestResultRule",
      {
        eventBus: props.agentEventBus,
        ruleName: `citadel-agent-import-manifest-result-${props.environment}`,
        description:
          "Routes async LLM-proposed agent-import manifest results (proposed/failed) to the result handler",
        eventPattern: {
          detailType: [
            "agent.import.manifest.proposed",
            "agent.import.manifest.failed",
          ],
        },
      },
    );
    agentImportManifestResultRule.addTarget(
      new targets.LambdaFunction(agentImportManifestResultHandler, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    const agentImportLambdaDataSource = makeLambdaDataSource(
      "AgentImport",
      agentImportResolverFunction,
    );

    makeResolver(
      "ImportAgentResolver",
      "Mutation",
      "importAgent",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "AttestAgentImportResolver",
      "Mutation",
      "attestAgentImport",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "DiscoverAgentsResolver",
      "Query",
      "discoverAgents",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "DescribeAgentCandidateResolver",
      "Query",
      "describeAgentCandidate",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "TestImportedAgentResolver",
      "Mutation",
      "testImportedAgent",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "ProbeAgentCandidateResolver",
      "Mutation",
      "probeAgentCandidate",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "ProbeImportReachabilityResolver",
      "Mutation",
      "probeImportReachability",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "ProposeAgentManifestTier3Resolver",
      "Mutation",
      "proposeAgentManifestTier3",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "AcceptProposedManifestTier3Resolver",
      "Mutation",
      "acceptProposedManifestTier3",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "PublishImportToGatewayResolver",
      "Mutation",
      "publishImportToGateway",
      agentImportLambdaDataSource,
    );
    makeResolver(
      "UnpublishImportFromGatewayResolver",
      "Mutation",
      "unpublishImportFromGateway",
      agentImportLambdaDataSource,
    );

    // ============================================================
    // Agent Code Resolver
    // ============================================================

    const agentCodeResolverFunction = new lambda.Function(
      this,
      "AgentCodeResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "agent-code-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          AGENT_BUCKET_NAME: `citadel-code-${props.environment}-${this.account}-${this.region}`,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          // Org/role gate (finding 1a9181a4): the resolver fetches the
          // agent's Registry record via RegistryService before any S3 or
          // DynamoDB access, reconciling its orgId against the caller via
          // the shared assertRowOrg gate (row-org-access.ts) — mirrors the
          // publish handler's REGISTRY_ID wiring in gateway-stack.ts.
          REGISTRY_ID: registryId,
          REGISTRY_GENERATION,
          // Platform-admin write confinement (CIT-657 PR 4): assertRowOrg
          // reads the role-gate mode (owned by BackendStack, referenced by
          // deterministic name) on an admin write to another organisation's
          // agent. Unset, the mode resolves to strict. ENVIRONMENT labels the
          // metric dimension in utils/emf.ts.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          ENVIRONMENT: props.environment,
          // CIT-833 (decision B): the code validator function, owned by
          // ArbiterStack and named by its deterministic name. updateAgentCode
          // calls it and records the findings; an unreachable function reads
          // as "not checked" and never blocks the save.
          CODE_VALIDATOR_FUNCTION: `citadel-code-validator-${props.environment}`,
        },
        // The save waits up to 10 s for the validator (code-validator-client).
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "AgentCodeResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // Registry access for the org/role gate (finding 1a9181a4) and for
    // approval invalidation on code change (agent-code-resolver.ts
    // invalidateApprovalForCodeChange). GetRegistryRecord feeds the gate and
    // the settle poll; UpdateRegistryRecord lets updateAgentCode write the
    // record's metadata so the registry demotes an approved record to DRAFT
    // before the S3 write. Never Create/Delete/List or a direct
    // UpdateRegistryRecordStatus — scoped to this registry's ARN (the gate
    // mirrors gateway-stack.ts's publish-handler owner gate, finding
    // 13a58234).
    // Role gate (CIT-657 PR 4): read the enforcement-mode parameter only.
    agentCodeResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );
    agentCodeResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "agent-registry:GetRegistryRecord",
          "agent-registry:UpdateRegistryRecord",
        ],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );

    // CIT-833: invoke the code validator function, on exactly its ARN (built
    // from its deterministic name, no wildcard and no `:*` qualifier). It is
    // the only function this resolver may invoke.
    agentCodeResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [
          `arn:aws:lambda:${this.region}:${this.account}:function:citadel-code-validator-${props.environment}`,
        ],
      }),
    );

    // S3 permissions for agent code — baseline grants by explicit,
    // deterministic ARN STRING (account/region interpolated, same pattern
    // as document-upload-resolver's INGESTION_TABLE ARN in projects-
    // stack.ts) rather than `props.codeBucket.bucketArn`, which would
    // render as a cross-stack Fn::ImportValue/GetAtt token — functionally
    // equivalent at deploy time (same bucket, same account/region) but NOT
    // byte-identical to the baseline's literal-string resources, which
    // would make rail 6 (IAM equivalence) report a false-positive
    // divergence. Reproduced verbatim (action set + resource scope).
    agentCodeResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:GetObjectVersion",
          "s3:ListBucket",
        ],
        resources: [
          `arn:aws:s3:::citadel-code-${props.environment}-${this.account}-${this.region}`,
          // Record-scoped keys only (agents/<recordId>/<basename>). A key
          // directly under agents/ belongs to no record and is not readable
          // or writable here (CIT-759).
          `arn:aws:s3:::citadel-code-${props.environment}-${this.account}-${this.region}/agents/*/*`,
        ],
      }),
    );
    props.agentConfigTable.grantReadData(agentCodeResolverFunction);

    const agentCodeLambdaDataSource = makeLambdaDataSource(
      "AgentCode",
      agentCodeResolverFunction,
    );

    makeResolver(
      "GetAgentCodeResolver",
      "Query",
      "getAgentCode",
      agentCodeLambdaDataSource,
    );
    makeResolver(
      "UpdateAgentCodeResolver",
      "Mutation",
      "updateAgentCode",
      agentCodeLambdaDataSource,
    );

    // ============================================================
    // Platform check function (CIT-815, decision D15 option A)
    // ============================================================
    //
    // Under the strict live-membership mode a host with no Cognito user
    // cannot reach the agent list or the Code tab's query, so the deploy
    // verification lost those two checks. This function answers them
    // server-side with its own identity and returns counts and states only
    // (platform-check.ts). It is read-only: Scan on the agents table and
    // GetObject on record-scoped code objects, nothing that writes.
    //
    // Invocable only with IAM: no AppSync data source, no function URL, no
    // resource policy, no trigger. The operator's own identity policy needs
    // lambda:InvokeFunction on this function (docs/RUNBOOKS.md, Platform
    // check). The name is generated, as for the other functions of this
    // stack; the output below carries it.
    const platformCheckFunction = new lambda.Function(
      this,
      "PlatformCheckFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "platform-check.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        description:
          "Read-only platform check for the deploy verification (CIT-815); invoke with IAM",
        environment: {
          AGENT_BUCKET_NAME: `citadel-code-${props.environment}-${this.account}-${this.region}`,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          ENVIRONMENT: props.environment,
          // Ceiling on code objects read per invocation (platform-check.ts).
          PLATFORM_CHECK_MAX_OBJECTS: "2000",
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 512,
        logGroup: new logs.LogGroup(this, "PlatformCheckFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );
    // Scan only, on the table itself (not its indexes). The grantReadData
    // helper would add Query, GetItem and BatchGetItem as well.
    platformCheckFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan"],
        resources: [props.agentConfigTable.tableArn],
      }),
    );
    // Record-scoped keys only (agents/<recordId>/<basename>), as the agent
    // code resolver's read grant (CIT-759). ListBucket on the bucket is what
    // turns a missing key into a 404 instead of a 403; the handler never
    // lists.
    platformCheckFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [
          `arn:aws:s3:::citadel-code-${props.environment}-${this.account}-${this.region}/agents/*/*`,
        ],
      }),
    );
    platformCheckFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket"],
        resources: [
          `arn:aws:s3:::citadel-code-${props.environment}-${this.account}-${this.region}`,
        ],
      }),
    );
    new cdk.CfnOutput(this, "PlatformCheckFunctionName", {
      value: platformCheckFunction.functionName,
      description:
        'Read-only platform check function (CIT-815). Invoke with IAM: aws lambda invoke --function-name <this value> --payload \'{"check":"all"}\' --cli-binary-format raw-in-base64-out out.json',
    });

    // ============================================================
    // Fabricator Request + Queue Resolvers
    // ============================================================

    const fabricatorRequestResolverFunction = new lambda.Function(
      this,
      "FabricatorRequestResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "fabricator-request-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          FABRICATOR_QUEUE_URL: `https://sqs.${this.region}.amazonaws.com/${this.account}/citadel-fabricator-queue-${props.environment}`,
          FABRICATION_JOBS_TABLE: `citadel-fabrication-jobs-${props.environment}`,
          // Tag-policy enforcement: reads the caller's organisation policy row
          // and the governance enforcement mode.
          ORGANIZATIONS_TABLE: props.organisationTable.tableName,
          // CIT-831: the integrations a request ticks are checked against
          // the caller's organisation. The table belongs to BackendStack and
          // is referenced by its deterministic name, like the jobs table.
          INTEGRATIONS_TABLE: `citadel-integrations-${props.environment}`,
          // CIT-850: the Project a Create Worker request names is checked
          // against the caller's organisation (assertProjectOrgAccess, one
          // GetItem; unset fails closed), and a platform admin is confined
          // to its own organisation by the role gate's mode (unset: strict).
          // roleGateModeEnvironment also sets ENVIRONMENT.
          PROJECTS_TABLE: props.projectsTable.tableName,
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "FabricatorRequestResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    fabricatorRequestResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:SendMessage", "sqs:GetQueueUrl"],
        resources: [
          `arn:aws:sqs:${this.region}:${this.account}:citadel-fabricator-queue-${props.environment}`,
        ],
      }),
    );

    // FabricationJobsTable (durable per-agent fabrication status) STAYS in
    // BackendStack — it is the dependency root consumed by ServicesStack's
    // intake runtime and ArbiterStack's fabricator Lambda too, so moving it
    // would require re-threading it through three stacks and risks
    // recreation. Referenced here by the SAME deterministic name +
    // constructed ARN pattern the baseline already uses for those other
    // cross-stack consumers (no circular dependency). Least privilege: the
    // request resolver only writes PENDING rows.
    const fabricationJobsTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-fabrication-jobs-${props.environment}`;
    fabricatorRequestResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [fabricationJobsTableArn],
      }),
    );

    // CIT-831: one Query on IntegrationIdIndex, to look up each ticked
    // integration's organisation. No other action, no table-level grant.
    fabricatorRequestResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-integrations-${props.environment}/index/IntegrationIdIndex`,
        ],
      }),
    );

    // CIT-850: GetItem only, on the projects table (no index, no write).
    fabricatorRequestResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [props.projectsTable.tableArn],
      }),
    );
    // CIT-850: read the role gate's mode parameter only.
    grantRoleGateModeRead(fabricatorRequestResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    // Tag-policy enforcement: read-only access to the organisations table.
    props.organisationTable.grantReadData(fabricatorRequestResolverFunction);
    // Tag-policy enforcement: governance enforcement mode (same SSM grant
    // shape as app-publish-handler in gateway-stack.ts).
    fabricatorRequestResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    const fabricatorQueueResolverFunction = new lambda.Function(
      this,
      "FabricatorQueueResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "fabricator-queue-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          FABRICATOR_QUEUE_URL: `https://sqs.${this.region}.amazonaws.com/${this.account}/citadel-fabricator-queue-${props.environment}`,
          FABRICATION_JOBS_TABLE: `citadel-fabrication-jobs-${props.environment}`,
          // utils/emf.ts labels its metric dimension from ENVIRONMENT and
          // defaults to "dev", which would mislabel metrics in other envs.
          ENVIRONMENT: props.environment,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "FabricatorQueueResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    fabricatorQueueResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:ReceiveMessage", "sqs:GetQueueAttributes"],
        resources: [
          `arn:aws:sqs:${this.region}:${this.account}:citadel-fabricator-queue-${props.environment}`,
        ],
      }),
    );
    // Least privilege (cross-tenant exposure fix, design evidence bf4a13f2):
    // the resolver now ALWAYS queries the org-scoped OrgIndex GSI by the
    // caller's own server-derived org — the raw table Scan is removed
    // entirely (it was the widest leak: an unfiltered harvest across every
    // tenant). dynamodb:Query is scoped to the GSI ARN only; the resolver no
    // longer reads the base table's primary index directly.
    fabricatorQueueResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Query"],
        resources: [`${fabricationJobsTableArn}/index/OrgIndex`],
      }),
    );

    const fabricatorRequestLambdaDataSource = makeLambdaDataSource(
      "FabricatorRequest",
      fabricatorRequestResolverFunction,
    );
    const fabricatorQueueLambdaDataSource = makeLambdaDataSource(
      "FabricatorQueue",
      fabricatorQueueResolverFunction,
    );

    makeResolver(
      "RequestAgentCreationResolver",
      "Mutation",
      "requestAgentCreation",
      fabricatorRequestLambdaDataSource,
    );
    makeResolver(
      "RequestToolCreationResolver",
      "Mutation",
      "requestToolCreation",
      fabricatorRequestLambdaDataSource,
    );
    makeResolver(
      "GetFabricatorQueueResolver",
      "Query",
      "getFabricatorQueue",
      fabricatorQueueLambdaDataSource,
    );

    // ============================================================
    // Fabrication Event Handler + Resolver + Rule
    // ============================================================

    const fabricationEventHandlerFunction = new lambda.Function(
      this,
      "FabricationEventHandlerFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "fabrication-event-handler.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "FabricationEventHandlerFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
        deadLetterQueueEnabled: true,
        deadLetterQueue: registryAsyncDlq,
      },
    );

    fabricationEventHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["appsync:GraphQL"],
        resources: [
          `${props.appSyncApi.arn}/types/Mutation/fields/publishFabricationEvent`,
        ],
      }),
    );

    // CIT-515: publishFabricationEvent is a fanout-only mutation. It was
    // served by fabricationEventHandlerFunction, which is the EventBridge
    // target: invoked as an AppSync resolver the event has no detail-type,
    // so the handler returned void, the mutation result was null and
    // onFabricationEvent subscribers received nothing. A NONE-type data
    // source echoes the schema-validated input (orgId is `ID!`, so an
    // org-less event is rejected before the resolver runs) as the result,
    // the same shape as governance-stack.ts's publishGovernanceEvent. The
    // mutation stays @aws_iam-only in the schema; the handler still holds
    // its appsync:GraphQL grant to call it.
    const fabricationEventNoneDataSource = new appsyncCfn.CfnDataSource(
      this,
      "FabricationEventNoneDataSource",
      {
        apiId: props.appSyncApi.apiId,
        name: "FabricationEventNoneDataSource",
        type: "NONE",
        description:
          "Passthrough data source for the publishFabricationEvent fanout mutation (CIT-515).",
      },
    );

    const publishFabricationEventResolver = new appsyncCfn.CfnResolver(
      this,
      "PublishFabricationEventResolver",
      {
        apiId: props.appSyncApi.apiId,
        typeName: "Mutation",
        fieldName: "publishFabricationEvent",
        dataSourceName: fabricationEventNoneDataSource.attrName,
        requestMappingTemplate: `{
  "version": "2017-02-28",
  "payload": $util.toJson($ctx.args.input)
}`,
        responseMappingTemplate: `$util.toJson($ctx.result)`,
      },
    );
    publishFabricationEventResolver.addResourceDependency(
      fabricationEventNoneDataSource,
    );

    // Wave-2a tenancy (finding 87a171ad section A): connect-time
    // authorization gate for onFabricationEvent(orgId: ID!) — same
    // handler/check as onChatter's authorizer in citadel-projects-dev,
    // wired independently here since RegistryStack owns its own AppSync
    // data source/resolver for this field.
    const fabricationEventSubscriptionAuthorizerFunction = new lambda.Function(
      this,
      "FabricationEventSubscriptionAuthorizerFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "chatter-subscription-authorizer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          USER_POOL_ID: props.userPool.userPoolId,
          // Live membership check (CIT-463, utils/live-authz-core.ts) — this
          // resolver is always strict and reads the membership row, not
          // Cognito; USER_ORG_MEMBERSHIP_TABLE replaces the AdminGetUser
          // grant below.
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 7): see the
          // chatter authorizer in projects-stack.ts.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(10),
        logGroup: new logs.LogGroup(
          this,
          "FabricationEventSubscriptionAuthorizerFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    // CIT-463: cognito-idp:AdminGetUser was unused dead weight (the
    // authorizer never called it) and is replaced by the DynamoDB read the
    // live membership check actually makes.
    props.userOrgMembershipTable.grantReadData(
      fabricationEventSubscriptionAuthorizerFunction,
    );
    grantRoleGateModeRead(fabricationEventSubscriptionAuthorizerFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const fabricationEventSubscriptionAuthorizerDataSource =
      makeLambdaDataSource(
        "FabricationEventSubscriptionAuthorizer",
        fabricationEventSubscriptionAuthorizerFunction,
      );

    // Subscription.onFabricationEvent response template, matching onChatter
    // in projects-stack.ts: an explicit enhanced data filter on orgId (the
    // FabricationEvent type's org field is orgId, selected by the
    // publishFabricationEvent mutation in
    // src/lambda/fabrication-event-handler.ts and guarded by
    // subscription-publisher-selection-sets.test.ts), then the CIT-463
    // invalidation filter on the caller's sub so the projects-owned
    // invalidateUserSubscriptions mutation can force-close this subscription
    // too.
    const ON_FABRICATION_EVENT_RESPONSE_MAPPING = `
$extensions.setSubscriptionFilter({
  "filterGroup": [{
    "filters": [{
      "fieldName": "orgId",
      "operator": "eq",
      "value": $ctx.args.orgId
    }]
  }]
})
${USER_SUB_INVALIDATION_FILTER_VTL}
$util.toJson($ctx.result)`;

    const onFabricationEventResolver = new appsyncCfn.CfnResolver(
      this,
      "OnFabricationEventSubscriptionAuthorizerResolver",
      {
        apiId: props.appSyncApi.apiId,
        typeName: "Subscription",
        fieldName: "onFabricationEvent",
        dataSourceName:
          fabricationEventSubscriptionAuthorizerDataSource.attrName,
        requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
        responseMappingTemplate: ON_FABRICATION_EVENT_RESPONSE_MAPPING,
      },
    );
    onFabricationEventResolver.addResourceDependency(
      fabricationEventSubscriptionAuthorizerDataSource,
    );

    // The FabricationEventRule (agent.fabricated / agent.fabrication.failed on
    // the shared bus, targeting fabricationEventHandlerFunction) belongs here
    // per the task's explicit scope note ("the phase-1 exclusion that
    // belongs here") — it was left in BackendStack during phase 1 because
    // its target function moves in this phase, not phase 1.
    const fabricationEventRule = new events.Rule(this, "FabricationEventRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-fabrication-${props.environment}`,
      description: "Captures agent fabrication completion and error events",
      eventPattern: {
        source: ["agent.fabricated", "agent.fabrication.failed"],
      },
    });

    fabricationEventRule.addTarget(
      new targets.LambdaFunction(fabricationEventHandlerFunction, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    // ============================================================
    // Registry Agent Record Resolver (the 28-field hot resolver) —
    // App CRUD, workflow binding, config, API keys, access control, metrics.
    // ============================================================

    const registryAgentRecordResolverFunction = new lambda.Function(
      this,
      "RegistryAgentRecordResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "registry-agent-record-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        functionName: `citadel-registry-agent-record-resolver-${props.environment}`,
        environment: {
          APPS_TABLE: props.appsTable.tableName,
          WORKFLOWS_TABLE: props.workflowsTable.tableName,
          AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
          // createApp/updateApp sourceProjectId org check
          // (assertProjectAccess reads this; unset fails closed).
          PROJECTS_TABLE: props.projectsTable.tableName,
          // assertAgentBindableToApp / getApp name resolution: decide whether
          // organisation ids that differ only by letter case are one
          // organisation (utils/org-identity.ts). Scan only, see the grant.
          ORGANIZATIONS_TABLE: props.organisationTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          USER_POOL_ID: props.userPool.userPoolId,
          REGISTRY_ID: registryId,
          REGISTRY_GENERATION,
          AUTHORITY_UNITS_TABLE: `citadel-authority-units-${props.environment}`,
          MODEL_CATALOG_TABLE: props.modelCatalogTable.tableName,
          ENVIRONMENT: props.environment,
          // updateApp approve/reject writes a 'registry-approval' ledger
          // row. Deterministic name: the table is ArbiterStack-owned, which
          // is instantiated after this stack (a construct reference would
          // be a cyclic stack dependency).
          GOVERNANCE_LEDGER_TABLE: `citadel-governance-ledger-${props.environment}`,
          // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
          ...ledgerRetentionEnv(),
          // utils/appsync-publish.ts reads this for updateApp's
          // publishAppStatusEvent (drives onAppStatusChange); unset, it
          // logs a warning and skips the push.
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
          // Role gate (utils/write-gate.ts, "workflow" kind), used by
          // bindWorkflowToApp (CIT-721): binding an org-level workflow needs
          // registry:update, staged by this parameter. Owned by BackendStack
          // and referenced here by deterministic name. Unset, the mode
          // resolves to strict and the bind is refused for every
          // non-architect, non-admin caller whatever the stage.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack
          // and referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        // 128MB default was a contributing factor in the retry-storm
        // timeout of finding ce7daab8 — Lambda allocates CPU proportionally
        // to memorySize, so the smallest tier left this resolver's
        // Registry-call-bound work (now bounded by resolveRecordId's own
        // 8s budget) with less headroom than the 30s function timeout
        // assumes. 512MB keeps CPU-bound retry/backoff and JSON parsing
        // work from adding avoidable latency on top of that budget.
        memorySize: 512,
        logGroup: new logs.LogGroup(
          this,
          "RegistryAgentRecordResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    if (props.executionsTable) {
      registryAgentRecordResolverFunction.addEnvironment(
        "EXECUTIONS_TABLE",
        props.executionsTable.tableName,
      );
      // Query on the one GSI the in-flight check reads; no table-level or
      // write access to executions.
      registryAgentRecordResolverFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:Query"],
          resources: [`${props.executionsTable.tableArn}/index/WorkflowIndex`],
        }),
      );
    }
    props.appsTable.grantReadWriteData(registryAgentRecordResolverFunction);
    props.workflowsTable.grantReadWriteData(
      registryAgentRecordResolverFunction,
    );
    // grantReadWriteData: the decideRecord belt-and-braces path writes
    // approval-cache fields (registryStatus, statusUpdatedAt) to the agents
    // table via UpdateCommand. grantReadData alone caused silent failures.
    props.agentConfigTable.grantReadWriteData(
      registryAgentRecordResolverFunction,
    );
    props.modelCatalogTable.grantReadData(registryAgentRecordResolverFunction);
    // GetItem-only: assertProjectAccess does a single keyed lookup.
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [props.projectsTable.tableArn],
      }),
    );
    // Scan-only: the table has no index on name, so listing the live
    // organisation names (utils/org-identity.ts) is a scan of one row per
    // organisation. Never written from this function.
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan"],
        resources: [props.organisationTable.tableArn],
      }),
    );
    props.agentEventBus.grantPutEventsTo(registryAgentRecordResolverFunction);
    // Ledger audit row for app approve/reject decisions. Explicit
    // PutItem-only statement by deterministic ARN, deliberately NOT
    // grantWriteData (the table is append-only).
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-governance-ledger-${props.environment}`,
        ],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-authority-units-${props.environment}`,
        ],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cognito-idp:AdminGetUser"],
        resources: [props.userPool.userPoolArn],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:GetCallerIdentity"],
        resources: ["*"],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/${props.environment}/app-api-key-pepper`,
        ],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [`arn:aws:kms:${this.region}:${this.account}:alias/aws/ssm`],
      }),
    );
    // Role gate (CIT-721): read the enforcement-mode parameter only.
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );
    // Live role (CIT-551): the live-membership mode parameter and the
    // caller's own membership row (GetItem by sub, no Scan or Query).
    grantLiveRoleRead(registryAgentRecordResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
    });
    // Governance enforcement mode (publish/attach approval gate reads the
    // rollout flag via getGovernanceEnforce). Mirrors the governance-flag
    // ssm:GetParameter grant pattern in backend-stack.ts (~lines 1160-1170)
    // / services-stack.ts (~line 1526).
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "agent-registry:CreateRegistryRecord",
          "agent-registry:UpdateRegistryRecord",
          "agent-registry:UpdateRegistryRecordStatus",
          "agent-registry:SubmitRegistryRecordForApproval",
          "agent-registry:DeleteRegistryRecord",
          "agent-registry:GetRegistryRecord",
          "agent-registry:ListRegistryRecords",
        ],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );
    // SigV4 call to the @aws_iam publishAppStatusEvent mutation, scoped to
    // that one field (same shape as the fabrication event handler's grant).
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["appsync:GraphQL"],
        resources: [
          `${props.appSyncApi.arn}/types/Mutation/fields/publishAppStatusEvent`,
        ],
      }),
    );
    // ApprovalCacheWriteFailed metric emission from the decideRecord
    // belt-and-braces path.
    registryAgentRecordResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: {
            "cloudwatch:namespace": "Citadel/Registry",
          },
        },
      }),
    );

    const registryAgentRecordLambdaDataSource = makeLambdaDataSource(
      "RegistryAgentRecord",
      registryAgentRecordResolverFunction,
    );

    // App CRUD
    makeResolver(
      "GetAppResolver",
      "Query",
      "getApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "ListAppsResolver",
      "Query",
      "listApps",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "CreateAppResolver",
      "Mutation",
      "createApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "UpdateAppResolver",
      "Mutation",
      "updateApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "DeleteAppResolver",
      "Mutation",
      "deleteApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "BindWorkflowToAppResolver",
      "Mutation",
      "bindWorkflowToApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "UnbindWorkflowFromAppResolver",
      "Mutation",
      "unbindWorkflowFromApp",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "UpdateAgentBindingResolver",
      "Mutation",
      "updateAgentBinding",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "AddAppComponentResolver",
      "Mutation",
      "addAppComponent",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "RemoveAppComponentResolver",
      "Mutation",
      "removeAppComponent",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "SetAppConfigSchemaResolver",
      "Mutation",
      "setAppConfigSchema",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "SetAppConfigValuesResolver",
      "Mutation",
      "setAppConfigValues",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "PublishAppStatusEventResolver",
      "Mutation",
      "publishAppStatusEvent",
      registryAgentRecordLambdaDataSource,
    );

    // App API-key management surface
    makeResolver(
      "CreateAppApiKeyResolver",
      "Mutation",
      "createAppApiKey",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "RevokeAppApiKeyResolver",
      "Mutation",
      "revokeAppApiKey",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "RotateAppApiKeyResolver",
      "Mutation",
      "rotateAppApiKey",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "ListAppApiKeysResolver",
      "Query",
      "listAppApiKeys",
      registryAgentRecordLambdaDataSource,
    );

    // Auth config
    makeResolver(
      "SetAppAuthConfigResolver",
      "Mutation",
      "setAppAuthConfig",
      registryAgentRecordLambdaDataSource,
    );

    // Access control
    makeResolver(
      "GrantAppAccessResolver",
      "Mutation",
      "grantAppAccess",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "RevokeAppAccessResolver",
      "Mutation",
      "revokeAppAccess",
      registryAgentRecordLambdaDataSource,
    );
    makeResolver(
      "ListAppAccessEntriesResolver",
      "Query",
      "listAppAccessEntries",
      registryAgentRecordLambdaDataSource,
    );

    // Metrics
    makeResolver(
      "GetAppMetricsResolver",
      "Query",
      "getAppMetrics",
      registryAgentRecordLambdaDataSource,
    );

    // cdk-nag suppressions for this stack's IAM4/IAM5 findings are applied
    // centrally in bin/app.ts via the shared `appLambdaSuppressions` stack
    // loop (same pattern backend/projects/services/arbiter/frontend/gateway
    // use) — no new suppression categories introduced here, per the
    // design's rail 5 requirement. Registry-ARN-wildcard suppressions for
    // RegistryAgentRecordResolverFunction / AgentImportResolverFunction /
    // AgentImportManifestResultHandler / registrySyncLambda are re-pointed
    // at this stack's paths in bin/app.ts.
  }
}
