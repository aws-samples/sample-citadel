/**
 * ProjectsStack — backend-stack-split phase 1 (decision 30e6d067).
 *
 * Moves the projects / conversations / documents / assessment /
 * design-progress / planning / chatter domain out of BackendStack into its
 * own satellite stack. Follows the governance-stack.ts precedent exactly:
 * L1 `CfnDataSource` + `CfnResolver` attached to BackendStack's AppSync API
 * via `props.appSyncApi.apiId` (a string token), each with its own
 * `appsync.amazonaws.com`-assumable IAM role + `grantInvoke`. This avoids
 * stamping this stack's Lambda ARNs into BackendStack's template, which
 * would create a BackendStack -> ProjectsStack dependency edge and complete
 * a cycle with ProjectsStack -> BackendStack (via the appSyncApi prop).
 *
 * functionName pinning is dropped on every moved Lambda (per the binding
 * design decision) — CFN auto-names them, and every invocation happens via
 * in-stack grantInvoke, never by name. This eliminates both the
 * `citadel-*-<env>` name collision with the (to-be-removed) backend copies
 * and the delete-before-create ordering dependency; the only remaining
 * cross-stack ordering requirement is resolver-field-uniqueness, enforced by
 * `addDependency(backendStack)` in bin/app.ts.
 *
 * The DynamoDB tables (Projects, Conversations, AgentStatus) and the
 * governance-gate tables (ADRs, ExecutionSpecifications,
 * AgentDesignAssessments) remain in BackendStack and are passed in as
 * props — moving them would trigger table recreation, which is unsafe.
 * agentStatusTable specifically stays in BackendStack because it is also
 * read/written by the unmoved agentMessageHandlerFunction.
 *
 * Contract:
 * Inputs (props): appSyncApi, agentEventBus, projectsTable,
 *                 conversationsTable, agentStatusTable, documentBucket,
 *                 adrsTable, executionSpecificationsTable,
 *                 agentDesignAssessmentsTable, idempotencyTable, userPool.
 * Outputs: none — this satellite is invoke-only from AppSync; no other
 *          stack imports anything from it.
 */
import * as cdk from "aws-cdk-lib";
import * as appsync from "aws-cdk-lib/aws-appsync";
// Cfn L1 AppSync constructs — used cross-stack to avoid creating data
// sources in the API owner's stack (see governance-stack.ts for the same
// pattern, applied there to the governance domain).
import { aws_appsync as appsyncCfn } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import { LAMBDA_ARCHITECTURE, NODE_RUNTIME } from "./runtime-constants";
import { describeAlarm } from "./runbook-links";
import {
  grantLiveRoleRead,
  liveMembershipParameterName,
  wireLiveMembershipReads,
} from "./live-membership";
import {
  grantRoleGateModeRead,
  roleGateModeEnvironment,
} from "./role-gate-mode";
import {
  USER_SUB_INVALIDATION_FILTER_VTL,
  invalidateUserSubscriptionsResponseVTL,
} from "./subscription-invalidation";

export interface ProjectsStackProps extends cdk.StackProps {
  environment: string;
  appSyncApi: appsync.GraphqlApi;
  agentEventBus: events.IEventBus;
  projectsTable: dynamodb.ITable;
  conversationsTable: dynamodb.ITable;
  /** Shared with the unmoved agentMessageHandlerFunction; stays in BackendStack. */
  agentStatusTable: dynamodb.ITable;
  documentBucket: Bucket;
  idempotencyTable: dynamodb.ITable;
  /** Governance-gate tables (C3/C7/C10) — owned by BackendStack, RETAIN policy. */
  adrsTable: dynamodb.ITable;
  executionSpecificationsTable: dynamodb.ITable;
  agentDesignAssessmentsTable: dynamodb.ITable;
  userPool: cognito.IUserPool;
  /**
   * Shared platform alarm topic (`citadel-alarms-<env>`, owned by
   * BackendStack). The two ProjectResolver operational alarms below page to
   * it — they moved out of BackendStack with the resolver but their SNS
   * action did not follow until now.
   */
  alarmTopic: sns.ITopic;
  /** Owner-org fallback for the intake consent resolver's org derivation. */
  userOrgMembershipTable: dynamodb.ITable;
  /**
   * Organisations table, read-only: the C3/C7/C10 phase gates apply the
   * organisation's enforcement-mode and cutoff override (CIT-623).
   */
  organisationTable: dynamodb.ITable;
}

export class ProjectsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProjectsStackProps) {
    super(scope, id, props);
    wireLiveMembershipReads(this, props.environment);

    // These literals match the CDK L2 defaults for
    // appsync.MappingTemplate.lambdaRequest() / lambdaResult() exactly
    // (single-line JSON, default payload `$util.toJson($ctx)`) — verified
    // against node_modules/aws-cdk-lib/aws-appsync/lib/mapping-template.js
    // — so the moved resolvers' behavior (rail 7) byte-matches the
    // pre-split baseline.
    const LAMBDA_REQUEST_MAPPING = `{"version": "2017-02-28", "operation": "Invoke", "payload": $util.toJson($ctx)}`;
    const LAMBDA_RESPONSE_MAPPING = `$util.toJson($ctx.result)`;

    /** Registers an appsync.amazonaws.com-assumable role + CfnDataSource for one Lambda, mirroring governance-stack.ts. */
    const makeLambdaDataSource = (
      logicalPrefix: string,
      fn: lambda.Function,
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
    // Project Resolver
    // ============================================================

    const projectResolverFunction = new lambda.Function(
      this,
      "ProjectResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "project-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          ENVIRONMENT: props.environment,
          ADRS_TABLE: props.adrsTable.tableName,
          EXECUTION_SPECS_TABLE: props.executionSpecificationsTable.tableName,
          AGENT_DESIGN_ASSESSMENTS_TABLE:
            props.agentDesignAssessmentsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          AGENT_STATUS_TABLE: props.agentStatusTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          USER_POOL_ID: props.userPool.userPoolId,
          // Role gate (utils/write-gate.ts): the parameter is owned by
          // BackendStack and referenced here by deterministic name.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack and
          // referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          // Phase gates (CIT-623): org enforcement-mode / cutoff override
          // (utils/governance-flag.ts reads the organisations table).
          ORGANIZATIONS_TABLE: props.organisationTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "ProjectResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    props.projectsTable.grantReadWriteData(projectResolverFunction);
    props.conversationsTable.grantReadWriteData(projectResolverFunction);
    props.agentStatusTable.grantReadWriteData(projectResolverFunction);
    props.adrsTable.grantReadData(projectResolverFunction);
    props.executionSpecificationsTable.grantReadData(projectResolverFunction);
    props.agentDesignAssessmentsTable.grantReadData(projectResolverFunction);
    props.agentEventBus.grantPutEventsTo(projectResolverFunction);

    // Phase gates (CIT-623): the organisation override is read with GetItem
    // only (governance-flag.ts readOrgRow), so grant that one action on the
    // table itself: no Scan/Query/BatchGetItem and no index/* resource, which
    // grantReadData would add.
    projectResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [props.organisationTable.tableArn],
      }),
    );
    // Phase gates: the deployment enforcement mode and cutoff
    // (governance-flag.ts). Without these reads the mode fails closed to
    // strict and the cutoff is unresolved.
    projectResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    projectResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cognito-idp:AdminGetUser"],
        resources: [props.userPool.userPoolArn],
      }),
    );

    // Role gate: read the enforcement-mode parameter only.
    projectResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );

    // Live role (CIT-551): the live-membership mode parameter and the caller's own
    // membership row.
    grantLiveRoleRead(projectResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
    });

    const projectLambdaDataSource = makeLambdaDataSource(
      "Project",
      projectResolverFunction,
    );

    makeResolver(
      "GetProjectResolver",
      "Query",
      "getProject",
      projectLambdaDataSource,
    );
    makeResolver(
      "ListProjectsResolver",
      "Query",
      "listProjects",
      projectLambdaDataSource,
    );
    makeResolver(
      "CreateProjectResolver",
      "Mutation",
      "createProject",
      projectLambdaDataSource,
    );
    makeResolver(
      "UpdateProjectResolver",
      "Mutation",
      "updateProject",
      projectLambdaDataSource,
    );
    makeResolver(
      "UploadDocumentResolver",
      "Mutation",
      "uploadDocument",
      projectLambdaDataSource,
    );

    // ============================================================
    // Conversation Resolver
    // ============================================================

    // Registry id/arn are published to SSM by BackendStack (same cross-stack
    // pattern as registry-stack.ts / services-stack.ts), so no construct
    // import or Fn::ImportValue is needed. The resolver's agent organization
    // check (assertAgentOrgAccess) reads the agent record from the Registry.
    const registryId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/id`,
    );
    const registryArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/arn`,
    );

    const conversationResolverFunction = new lambda.Function(
      this,
      "ConversationResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "conversation-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          AGENT_STATUS_TABLE: props.agentStatusTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
          REGISTRY_ID: registryId,
          // Dimension of the role-gate and live-role metrics (utils/emf.ts);
          // unset would label them with the default "dev".
          ENVIRONMENT: props.environment,
          // Role gate (utils/write-gate.ts, "project" category on
          // sendMessage): the parameter is owned by BackendStack and
          // referenced here by deterministic name, as for the project
          // resolver.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack and
          // referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "ConversationResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    props.conversationsTable.grantReadWriteData(conversationResolverFunction);
    props.agentStatusTable.grantReadWriteData(conversationResolverFunction);
    props.projectsTable.grantReadData(conversationResolverFunction);
    props.agentEventBus.grantPutEventsTo(conversationResolverFunction);

    // CIT-268: conversation-resolver publishes TURN_ACCEPTED via the
    // publishConversationMessage IAM-only AppSync mutation to fire the
    // onConversationMessage subscription before the EventBridge dispatch.
    conversationResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["appsync:GraphQL"],
        resources: [
          `${props.appSyncApi.arn}/types/Mutation/fields/publishConversationMessage`,
        ],
      }),
    );

    // assertAgentOrgAccess reads the agent record (GetRegistryRecord) and
    // fails closed when it cannot, so this grant is required, not optional.
    // Read-only; same action and resource shape as the other registry readers.
    conversationResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["agent-registry:GetRegistryRecord"],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );

    // Role gate: read the enforcement-mode parameter only. The "project"
    // category needs no registry read beyond the grant above.
    conversationResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );

    // Live role (CIT-551): the live-membership mode parameter and the caller's own
    // membership row.
    grantLiveRoleRead(conversationResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
    });

    const conversationLambdaDataSource = makeLambdaDataSource(
      "Conversation",
      conversationResolverFunction,
    );

    makeResolver(
      "GetConversationHistoryResolver",
      "Query",
      "getConversationHistory",
      conversationLambdaDataSource,
    );
    makeResolver(
      "SendMessageResolver",
      "Mutation",
      "sendMessage",
      conversationLambdaDataSource,
    );
    makeResolver(
      "PublishConversationMessageResolver",
      "Mutation",
      "publishConversationMessage",
      conversationLambdaDataSource,
    );
    makeResolver(
      "SendMessageToAgentResolver",
      "Mutation",
      "sendMessageToAgent",
      conversationLambdaDataSource,
    );

    // ============================================================
    // Agent (status) Resolver
    // ============================================================

    const agentResolverFunction = new lambda.Function(
      this,
      "AgentResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "agent-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          CONVERSATIONS_TABLE: props.conversationsTable.tableName,
          AGENT_STATUS_TABLE: props.agentStatusTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          // Dimension of the role-gate and live-role metrics (utils/emf.ts);
          // unset would label them with the default "dev".
          ENVIRONMENT: props.environment,
          // Role gate (utils/write-gate.ts, "project" kind with the update
          // action on updateAgentStatus, CIT-584, CIT-599): the parameter is
          // owned by BackendStack and referenced here by deterministic name,
          // as for the conversation resolver.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack and
          // referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "AgentResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    props.agentStatusTable.grantReadWriteData(agentResolverFunction);
    props.projectsTable.grantReadData(agentResolverFunction);
    props.agentEventBus.grantPutEventsTo(agentResolverFunction);

    // Role gate: read the enforcement-mode parameter only. The "conversation"
    // kind needs no registry read.
    agentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );

    // Live role (CIT-551): the live-membership mode parameter and the caller's own
    // membership row.
    grantLiveRoleRead(agentResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
    });

    const agentLambdaDataSource = makeLambdaDataSource(
      "Agent",
      agentResolverFunction,
    );

    makeResolver(
      "GetAgentStatusResolver",
      "Query",
      "getAgentStatus",
      agentLambdaDataSource,
    );

    // updateAgentStatus (finding 0018a6d7): sibling of getAgentStatus on the
    // same agent-resolver.ts handler, same Lambda, same datasource. Handler
    // enforces the identical project-membership/org check as getAgentStatus
    // (see agent-resolver.ts updateAgentStatus doc comment) before writing,
    // after the role gate (CIT-584).
    makeResolver(
      "UpdateAgentStatusResolver",
      "Mutation",
      "updateAgentStatus",
      agentLambdaDataSource,
    );

    // ============================================================
    // Document Upload Resolver
    // ============================================================

    const documentUploadResolverFunction = new lambda.Function(
      this,
      "DocumentUploadResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "document-upload-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          DOCUMENT_BUCKET: props.documentBucket.bucketName,
          KB_ID_PARAM: `/citadel/knowledge-base-id-${props.environment}`,
          DS_ID_PARAM: `/citadel/knowledge-base-datasource-id-${props.environment}`,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          // Source-of-truth jobs table (created in ServicesStack). Referenced
          // by deterministic name — NOT a cross-stack construct import —
          // mirroring the pre-split backend-stack.ts wiring exactly: importing
          // the table construct here would require threading it through
          // BackendStack -> ProjectsStack -> ServicesStack, and ServicesStack
          // already depends on BackendStack. The resolver reads this table
          // first and degrades to a Bedrock KB query if the var/table is
          // absent.
          INGESTION_TABLE: `citadel-document-ingestion-${props.environment}`,
          ENVIRONMENT: props.environment,
          // Role gate (utils/write-gate.ts): same wiring as the project
          // resolver. The parameter is owned by BackendStack and referenced
          // here by deterministic name; REGISTRY_ID is the Registry id
          // published to SSM above (write-gate's app-role check).
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack and
          // referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          REGISTRY_ID: registryId,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "DocumentUploadResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    props.documentBucket.grantPut(documentUploadResolverFunction);
    props.documentBucket.grantRead(documentUploadResolverFunction);
    props.documentBucket.grantDelete(documentUploadResolverFunction);
    props.projectsTable.grantReadData(documentUploadResolverFunction);
    // Resolve the KB id published by ServicesStack via SSM (same cross-stack
    // pattern services-stack.ts uses for registryId/registryArn) to avoid
    // a direct construct import that would create a dependency cycle.
    const kbId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/knowledge-base-id-${props.environment}`,
    );
    const knowledgeBaseArn = `arn:aws:bedrock:${this.region}:${this.account}:knowledge-base/${kbId}`;

    documentUploadResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:GetKnowledgeBaseDocuments",
          "bedrock:DeleteKnowledgeBaseDocuments",
        ],
        resources: [knowledgeBaseArn],
      }),
    );
    documentUploadResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/knowledge-base-id-${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/knowledge-base-datasource-id-${props.environment}`,
        ],
      }),
    );
    // Role gate: read the enforcement-mode parameter only.
    documentUploadResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );

    // Live role (CIT-551): the live-membership mode parameter and the caller's own
    // membership row.
    grantLiveRoleRead(documentUploadResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
    });
    // Role gate app-role check reads the app record; read-only, same action
    // and resource shape as the conversation resolver's registry grant.
    documentUploadResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["agent-registry:GetRegistryRecord"],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );
    props.agentEventBus.grantPutEventsTo(documentUploadResolverFunction);

    // Read-only access to the authoritative document-ingestion jobs table —
    // ARN built from account/region/name (deterministic), same rationale as
    // INGESTION_TABLE above.
    const ingestionTableName = `citadel-document-ingestion-${props.environment}`;
    const ingestionTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/${ingestionTableName}`;
    documentUploadResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [
          ingestionTableArn,
          `${ingestionTableArn}/index/status-index`,
        ],
      }),
    );

    const documentUploadLambdaDataSource = makeLambdaDataSource(
      "DocumentUpload",
      documentUploadResolverFunction,
    );

    makeResolver(
      "GenerateDocumentUploadUrlResolver",
      "Mutation",
      "generateDocumentUploadUrl",
      documentUploadLambdaDataSource,
    );
    makeResolver(
      "GetDocumentIngestionStatusResolver",
      "Query",
      "getDocumentIngestionStatus",
      documentUploadLambdaDataSource,
    );
    makeResolver(
      "ListProjectDocumentsResolver",
      "Query",
      "listProjectDocuments",
      documentUploadLambdaDataSource,
    );
    makeResolver(
      "DeleteDocumentResolver",
      "Mutation",
      "deleteDocument",
      documentUploadLambdaDataSource,
    );

    // ============================================================
    // Document Resolver (versions + PDF generation)
    // ============================================================

    const documentResolverFunction = new lambda.Function(
      this,
      "DocumentResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "document-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          SESSION_BUCKET: `citadel-sessions-${props.environment}-${this.account}-${this.region}`,
          PDF_GENERATOR_FUNCTION: `citadel-pdf-generator-${props.environment}`,
          PROJECTS_TABLE: props.projectsTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 8): the
          // project helpers read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) for an admin's use of another
          // organisation's project. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.minutes(6), // PDF generation can take up to 5 min
        logGroup: new logs.LogGroup(this, "DocumentResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    props.projectsTable.grantReadData(documentResolverFunction);
    grantRoleGateModeRead(documentResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });
    const sessionBucketArn = `arn:aws:s3:::citadel-sessions-${props.environment}-${this.account}-${this.region}`;
    documentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "s3:GetObject",
          "s3:ListBucket",
          "s3:ListBucketVersions",
          "s3:GetObjectVersion",
        ],
        resources: [sessionBucketArn, `${sessionBucketArn}/*`],
      }),
    );
    documentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:PutObject"],
        resources: [`${sessionBucketArn}/*`],
      }),
    );
    documentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["lambda:InvokeFunction"],
        resources: [
          `arn:aws:lambda:${this.region}:${this.account}:function:citadel-pdf-generator-${props.environment}`,
        ],
      }),
    );

    const documentLambdaDataSource = makeLambdaDataSource(
      "Document",
      documentResolverFunction,
    );

    makeResolver(
      "GetProjectDocumentResolver",
      "Query",
      "getProjectDocument",
      documentLambdaDataSource,
    );
    makeResolver(
      "ListDocumentVersionsResolver",
      "Query",
      "listDocumentVersions",
      documentLambdaDataSource,
    );
    makeResolver(
      "GetDocumentVersionResolver",
      "Query",
      "getDocumentVersion",
      documentLambdaDataSource,
    );
    makeResolver(
      "GenerateDocumentPdfResolver",
      "Mutation",
      "generateDocumentPdf",
      documentLambdaDataSource,
    );

    // ============================================================
    // Chatter Publisher + Resolver
    // ============================================================

    // --- Shared per-stack async DLQ (CIT-125 slice A) ----------------------
    // Function-level Lambda DeadLetterConfig, matching governance-notifier's
    // established shape — catches handler-throw drops that Lambda's
    // internal async retry exhausts, which an EventBridge target-level DLQ
    // cannot see. Every consumer Lambda defined in THIS stack sets
    // `deadLetterQueue: projectsAsyncDlq`. All 4 consumers here are MOVED
    // lambdas (rail-6 subjects): the new sqs:SendMessage grant this DLQ
    // implies must be allowlisted in move-manifest.ts's
    // ALLOWED_SATELLITE_ADDED_STATEMENTS or rail 6 flags it as an
    // unauthorized privilege broadening vs the backend baseline.
    const projectsAsyncDlq = new cdk.aws_sqs.Queue(this, "ProjectsAsyncDlq", {
      queueName: `citadel-projects-async-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    const chatterPublisherFunction = new lambda.Function(
      this,
      "ChatterPublisherFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "chatter-publisher.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
          ENVIRONMENT: props.environment,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "ChatterPublisherFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: projectsAsyncDlq,
      },
    );

    chatterPublisherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["appsync:GraphQL"],
        resources: [
          `${props.appSyncApi.arn}/types/Mutation/fields/publishChatter`,
        ],
      }),
    );

    const chatterResolverFunction = new lambda.Function(
      this,
      "ChatterResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "chatter-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "ChatterResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    const chatterLambdaDataSource = makeLambdaDataSource(
      "Chatter",
      chatterResolverFunction,
    );

    makeResolver(
      "PublishChatterResolver",
      "Mutation",
      "publishChatter",
      chatterLambdaDataSource,
    );

    // Wave-2a tenancy (finding 87a171ad section A): connect-time
    // authorization gate for onChatter(orgId: ID!). AppSync's implicit
    // subscription filter (orgId arg vs the published message's orgId
    // field) is not isolation on its own — a client could subscribe with
    // an arbitrary orgId. This resolver rejects the subscribe attempt
    // when the requested orgId does not match the caller's own
    // organization (unless the caller is an admin). Shared with
    // onFabricationEvent in citadel-registry-dev — same handler code,
    // wired independently per satellite stack since each owns its own
    // AppSync data source/resolver.
    const chatterSubscriptionAuthorizerFunction = new lambda.Function(
      this,
      "ChatterSubscriptionAuthorizerFunction",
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
          // Platform-admin content-read confinement (CIT-657 PR 7): an
          // admin's subscribe to another organisation's chatter reads the
          // role-gate mode (owned by BackendStack, referenced by
          // deterministic name). ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(10),
        logGroup: new logs.LogGroup(
          this,
          "ChatterSubscriptionAuthorizerFunctionLogs",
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
      chatterSubscriptionAuthorizerFunction,
    );
    grantRoleGateModeRead(chatterSubscriptionAuthorizerFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const chatterSubscriptionAuthorizerDataSource = makeLambdaDataSource(
      "ChatterSubscriptionAuthorizer",
      chatterSubscriptionAuthorizerFunction,
    );

    // Subscription.onChatter response template: an explicit enhanced data
    // filter on orgId, then the CIT-463 invalidation filter, then the
    // passthrough result.
    //
    // Data filter: AppSync's implicit argument filter on orgId is the only
    // thing that scoped this stream to one organisation before, and AWS does
    // not document it as a tenancy control. setSubscriptionFilter states the
    // isolation in the template. orgId is a field of AgentChatterMessage and
    // is selected by the publishChatter mutation in
    // src/lambda/chatter-publisher.ts (guarded by
    // subscription-publisher-selection-sets.test.ts); an enhanced filter can
    // only match fields that are in the mutation result.
    //
    // Invalidation filter (CIT-463): registers the caller's sub so
    // invalidateUserSubscriptions (below) can force-close this subscription
    // when membership changes. AWS documents it alongside an explicit
    // setSubscriptionFilter.
    const ON_CHATTER_RESPONSE_MAPPING = `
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

    const onChatterResolver = new appsyncCfn.CfnResolver(
      this,
      "OnChatterSubscriptionAuthorizerResolver",
      {
        apiId: props.appSyncApi.apiId,
        typeName: "Subscription",
        fieldName: "onChatter",
        dataSourceName: chatterSubscriptionAuthorizerDataSource.attrName,
        requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
        responseMappingTemplate: ON_CHATTER_RESPONSE_MAPPING,
      },
    );
    onChatterResolver.addResourceDependency(
      chatterSubscriptionAuthorizerDataSource,
    );

    // CIT-463: IAM-only invalidation mutation (user-management-resolver.ts
    // calls it after writing the revocation watermark). NONE data source —
    // same "publish + fanout" shape as governance-stack.ts's
    // publishGovernanceEvent, except the response template calls
    // invalidateSubscriptions instead of echoing a payload for fan-out. AWS
    // docs: "treat mutations used to invalidate subscription connections as
    // administrative operations" — @aws_iam on the schema field is that
    // restriction.
    const invalidateUserSubscriptionsDataSource = new appsyncCfn.CfnDataSource(
      this,
      "InvalidateUserSubscriptionsNoneDataSource",
      {
        apiId: props.appSyncApi.apiId,
        name: "InvalidateUserSubscriptionsNoneDataSource",
        type: "NONE",
        description:
          "Passthrough data source for the invalidateUserSubscriptions mutation (CIT-463).",
      },
    );

    const invalidateUserSubscriptionsResolver = new appsyncCfn.CfnResolver(
      this,
      "InvalidateUserSubscriptionsResolver",
      {
        apiId: props.appSyncApi.apiId,
        typeName: "Mutation",
        fieldName: "invalidateUserSubscriptions",
        dataSourceName: invalidateUserSubscriptionsDataSource.attrName,
        requestMappingTemplate: `{
  "version": "2017-02-28",
  "payload": { "sub": $util.toJson($ctx.args.sub) }
}`,
        // Every Subscription field that registers the userSub invalidation
        // filter is invalidated (the list is shared with those resolvers and
        // with the Lambda caller, src/utils/subscription-invalidation.ts).
        // AppSync resolvers are per-(type,field), not per-owning-stack, so
        // one mutation covers fields owned by other stacks. AppSync allows 5
        // invalidateSubscriptions calls per request, so the calls are split
        // into parts and the caller sends one request per part.
        responseMappingTemplate: invalidateUserSubscriptionsResponseVTL(),
      },
    );
    invalidateUserSubscriptionsResolver.addResourceDependency(
      invalidateUserSubscriptionsDataSource,
    );

    // EventBridge rule for agent chatter — narrowed (chatter-producer
    // stamping fix) to the exact sources the known, orgId-stamping
    // producers emit and TaskRunner.tsx's onChatter subscription /
    // chatter-publisher.ts actually consume:
    //   - "citadel"            -> message.sent_to_agent
    //     (conversation-resolver.ts)
    //   - "citadel.workflows"  -> workflow.* + supervisor.chatter
    //     (arbiter/stepRunner/events.py, workflow-resolver.ts's
    //     workflow.created)
    //   - "citadel.supervisor" -> chatter, supervisor.feedback,
    //     task.response, execution.paused
    //     (arbiter/supervisor/index.py's SUPERVISOR_RESPONSE_SOURCE;
    //     every supervisor put_events entry must use it, a bare
    //     "supervisor" Source is dropped by this rule)
    //   - "agent_intake.usage" -> intake.usage.captured
    //     (service/agent_intake_single/tools/state.py)
    // No longer a bus-wide catch-all ({ prefix: "" }) — that previously
    // matched every event on the shared bus, most of which never carry
    // detail.orgId and were refused downstream by chatter-publisher.ts.
    const chatterRule = new events.Rule(this, "ChatterRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-chatter-${props.environment}`,
      description: "Captures all agent communication for real-time display",
      eventPattern: {
        source: [
          "citadel",
          "citadel.workflows",
          "citadel.supervisor",
          "agent_intake.usage",
        ],
      },
    });

    chatterRule.addTarget(
      new targets.LambdaFunction(chatterPublisherFunction, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    // ============================================================
    // Project Progress Updater
    // ============================================================

    const projectProgressUpdater = new lambda.Function(
      this,
      "ProjectProgressUpdater",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "project-progress-updater.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          IDEMPOTENCY_TABLE: props.idempotencyTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "ProjectProgressUpdaterLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: projectsAsyncDlq,
      },
    );

    props.projectsTable.grantReadWriteData(projectProgressUpdater);
    props.idempotencyTable.grantReadWriteData(projectProgressUpdater);

    const progressUpdateRule = new events.Rule(this, "ProgressUpdateRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-progress-update-${props.environment}`,
      description: "Updates project progress from agent events",
      eventPattern: {
        detailType: ["intake.progress.updated"],
        source: [
          "agent_intake.assessment",
          "agent_intake.design",
          "agent_intake.planning",
          "agent_intake.implementation",
        ],
      },
    });

    progressUpdateRule.addTarget(
      new targets.LambdaFunction(projectProgressUpdater, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    // ============================================================
    // Assessment Completion Notifier + Resolver + Rule
    // ============================================================

    const assessmentCompletionNotifier = new lambda.Function(
      this,
      "AssessmentCompletionNotifier",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "assessment-completion-notifier.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "AssessmentCompletionNotifierLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: projectsAsyncDlq,
      },
    );

    props.appSyncApi.grantMutation(
      assessmentCompletionNotifier,
      "publishAssessmentCompletion",
    );

    const assessmentCompletionRule = new events.Rule(
      this,
      "AssessmentCompletionRule",
      {
        eventBus: props.agentEventBus,
        ruleName: `citadel-assessment-completion-${props.environment}`,
        description: "Triggers when all assessment dimensions are complete",
        eventPattern: {
          detailType: ["assessment.completed"],
          source: ["citadel.assessment"],
        },
      },
    );

    assessmentCompletionRule.addTarget(
      new targets.LambdaFunction(assessmentCompletionNotifier, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    const assessmentCompletionResolverFunction = new lambda.Function(
      this,
      "AssessmentCompletionResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "assessment-completion-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "AssessmentCompletionResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    const assessmentCompletionLambdaDataSource = makeLambdaDataSource(
      "AssessmentCompletion",
      assessmentCompletionResolverFunction,
    );

    makeResolver(
      "PublishAssessmentCompletionResolver",
      "Mutation",
      "publishAssessmentCompletion",
      assessmentCompletionLambdaDataSource,
    );

    // ============================================================
    // Assessment Progress Resolver
    // ============================================================

    const sessionMemoryTableName = `citadel-session-memory-${props.environment}`;
    const sessionMemoryTableArn = `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-session-memory-${props.environment}`;

    const assessmentProgressResolverFunction = new lambda.Function(
      this,
      "AssessmentProgressResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "assessment-progress-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          SESSION_MEMORY_TABLE: sessionMemoryTableName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 8): the
          // project helpers read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) for an admin's use of another
          // organisation's project. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "AssessmentProgressResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    assessmentProgressResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [sessionMemoryTableArn],
      }),
    );
    // Project-access gate (assertProjectAccess) reads the project row.
    props.projectsTable.grantReadData(assessmentProgressResolverFunction);
    grantRoleGateModeRead(assessmentProgressResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const assessmentProgressLambdaDataSource = makeLambdaDataSource(
      "AssessmentProgress",
      assessmentProgressResolverFunction,
    );

    makeResolver(
      "GetAssessmentProgressResolver",
      "Query",
      "getAssessmentProgress",
      assessmentProgressLambdaDataSource,
    );

    // ============================================================
    // Intake Consent Gate Resolver
    // ============================================================

    const intakeConsentResolverFunction = new lambda.Function(
      this,
      "IntakeConsentResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "intake-consent-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          SESSION_MEMORY_TABLE: sessionMemoryTableName,
          PROJECTS_TABLE: `citadel-projects-${props.environment}`,
          CONVERSATIONS_TABLE: `citadel-conversations-${props.environment}`,
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          // Dimension of the role-gate and live-role metrics (utils/emf.ts).
          ENVIRONMENT: props.environment,
          // Role gate (utils/write-gate.ts, "project" category on
          // recordIntakeConsent): the parameter is owned by BackendStack and
          // referenced here by deterministic name.
          ROLE_GATE_PARAMETER: `/citadel/authz/role-gate/${props.environment}`,
          // Live role (CIT-551): the mode parameter, owned by BackendStack and
          // referenced by deterministic name.
          LIVE_MEMBERSHIP_PARAMETER: liveMembershipParameterName(
            props.environment,
          ),
        },
        timeout: cdk.Duration.seconds(10),
        logGroup: new logs.LogGroup(this, "IntakeConsentResolverFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    // PutItem on session-memory table for writing consent records.
    intakeConsentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [sessionMemoryTableArn],
      }),
    );

    // GetItem + Scan on projects and conversations for org derivation.
    intakeConsentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Scan"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-projects-${props.environment}`,
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-conversations-${props.environment}`,
        ],
      }),
    );

    // Owner-org fallback (same pattern as intake-orchestration-resolver).
    props.userOrgMembershipTable.grantReadData(intakeConsentResolverFunction);

    // Role gate: read the enforcement-mode parameter only. The gate's tenant
    // check reads the project row, covered by the GetItem grant above.
    intakeConsentResolverFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/authz/role-gate/${props.environment}`,
        ],
      }),
    );

    // Live role (CIT-551): the live-membership mode parameter (the table read is granted above).
    grantLiveRoleRead(intakeConsentResolverFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
      membershipTableArn: props.userOrgMembershipTable.tableArn,
      membershipReadGranted: true,
    });

    const intakeConsentDataSource = makeLambdaDataSource(
      "IntakeConsent",
      intakeConsentResolverFunction,
    );

    makeResolver(
      "RecordIntakeConsentResolver",
      "Mutation",
      "recordIntakeConsent",
      intakeConsentDataSource,
    );

    // ============================================================
    // Design Progress Notifier + Resolver + Rule
    // ============================================================

    const designProgressNotifier = new lambda.Function(
      this,
      "DesignProgressNotifier",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "design-progress-notifier.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          APPSYNC_ENDPOINT: props.appSyncApi.graphqlUrl,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "DesignProgressNotifierLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
        deadLetterQueueEnabled: true,
        deadLetterQueue: projectsAsyncDlq,
      },
    );

    props.appSyncApi.grantMutation(
      designProgressNotifier,
      "publishDesignProgress",
    );

    const designProgressRule = new events.Rule(this, "DesignProgressRule", {
      eventBus: props.agentEventBus,
      ruleName: `citadel-design-progress-${props.environment}`,
      description: "Triggers when design section progress is updated",
      eventPattern: {
        detailType: ["design.progress.updated"],
        source: ["agent2.design"],
      },
    });

    designProgressRule.addTarget(
      new targets.LambdaFunction(designProgressNotifier, {
        retryAttempts: 2,
        maxEventAge: cdk.Duration.hours(2),
      }),
    );

    const designProgressResolverFunction = new lambda.Function(
      this,
      "DesignProgressResolverFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "design-progress-resolver.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(
          this,
          "DesignProgressResolverFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    const designProgressLambdaDataSource = makeLambdaDataSource(
      "DesignProgress",
      designProgressResolverFunction,
    );

    makeResolver(
      "PublishDesignProgressResolver",
      "Mutation",
      "publishDesignProgress",
      designProgressLambdaDataSource,
    );

    // Finding 195b2a58 item b: connect-time authorization gate for
    // onDesignProgress(projectId: ID!), mirroring the onChatter wiring
    // above. Reconciles the requested projectId against the caller via the
    // shared assertProjectAccess gate (project-scoped, not org-scoped —
    // see design-progress-subscription-authorizer.ts's doc comment) before
    // AppSync registers the subscription's implicit filter.
    const designProgressSubscriptionAuthorizerFunction = new lambda.Function(
      this,
      "DesignProgressSubscriptionAuthorizerFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "design-progress-subscription-authorizer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          USER_POOL_ID: props.userPool.userPoolId,
          // Live membership check (CIT-463, utils/live-authz-read.ts) —
          // mirrors the chatter authorizer: always strict, reads the
          // membership row directly rather than Cognito.
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 8): the
          // project helpers read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) for an admin's use of another
          // organisation's project. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(10),
        logGroup: new logs.LogGroup(
          this,
          "DesignProgressSubscriptionAuthorizerFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    props.projectsTable.grantReadData(
      designProgressSubscriptionAuthorizerFunction,
    );
    props.userOrgMembershipTable.grantReadData(
      designProgressSubscriptionAuthorizerFunction,
    );
    grantRoleGateModeRead(designProgressSubscriptionAuthorizerFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const designProgressSubscriptionAuthorizerDataSource = makeLambdaDataSource(
      "DesignProgressSubscriptionAuthorizer",
      designProgressSubscriptionAuthorizerFunction,
    );

    // CIT-463: invalidation filter, same as the project-keyed fields below,
    // so invalidateUserSubscriptions can force-close this subscription when
    // membership changes.
    const onDesignProgressResolver = new appsyncCfn.CfnResolver(
      this,
      "OnDesignProgressSubscriptionAuthorizerResolver",
      {
        apiId: props.appSyncApi.apiId,
        typeName: "Subscription",
        fieldName: "onDesignProgress",
        dataSourceName: designProgressSubscriptionAuthorizerDataSource.attrName,
        requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
        responseMappingTemplate: `
${USER_SUB_INVALIDATION_FILTER_VTL}
$util.toJson($ctx.result)`,
      },
    );
    onDesignProgressResolver.addResourceDependency(
      designProgressSubscriptionAuthorizerDataSource,
    );

    // ============================================================
    // Project Subscription Authorizer (CIT-253)
    // ============================================================
    // Shared connect-time gate for the 4 project-keyed subscription fields
    // that were previously ungated: onAgentStatusUpdate,
    // onConversationMessage, onProjectProgress, onAssessmentCompleted.
    // Same assertProjectAccess gate as onDesignProgress but handled by a
    // single Lambda with a field-name switch.
    const projectSubscriptionAuthorizerFunction = new lambda.Function(
      this,
      "ProjectSubscriptionAuthorizerFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "project-subscription-authorizer.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          PROJECTS_TABLE: props.projectsTable.tableName,
          USER_POOL_ID: props.userPool.userPoolId,
          // Live membership check (CIT-463, utils/live-authz-core.ts) —
          // mirrors the chatter authorizer: always strict, reads the
          // membership row directly rather than Cognito.
          USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 8): the
          // project helpers read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) for an admin's use of another
          // organisation's project. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(10),
        logGroup: new logs.LogGroup(
          this,
          "ProjectSubscriptionAuthorizerFunctionLogs",
          {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          },
        ),
      },
    );

    props.projectsTable.grantReadData(projectSubscriptionAuthorizerFunction);
    props.userOrgMembershipTable.grantReadData(
      projectSubscriptionAuthorizerFunction,
    );
    grantRoleGateModeRead(projectSubscriptionAuthorizerFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const projectSubscriptionAuthorizerDataSource = makeLambdaDataSource(
      "ProjectSubscriptionAuthorizer",
      projectSubscriptionAuthorizerFunction,
    );

    // CIT-463: invalidation filter on each field's response mapping,
    // mirroring onChatter's ON_CHATTER_RESPONSE_MAPPING — registers the
    // caller's sub so invalidateUserSubscriptions can force-close these
    // subscriptions when membership changes.
    const PROJECT_FIELD_RESPONSE_MAPPING = `
${USER_SUB_INVALIDATION_FILTER_VTL}
$util.toJson($ctx.result)`;

    for (const field of [
      "onAgentStatusUpdate",
      "onConversationMessage",
      "onProjectProgress",
      "onAssessmentCompleted",
    ] as const) {
      const resolver = new appsyncCfn.CfnResolver(
        this,
        `${field.charAt(0).toUpperCase() + field.slice(1)}SubscriptionAuthorizerResolver`,
        {
          apiId: props.appSyncApi.apiId,
          typeName: "Subscription",
          fieldName: field,
          dataSourceName: projectSubscriptionAuthorizerDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: PROJECT_FIELD_RESPONSE_MAPPING,
        },
      );
      resolver.addResourceDependency(projectSubscriptionAuthorizerDataSource);
    }

    // ============================================================
    // Report Download URL Generator
    // ============================================================

    const sessionBucketName = `citadel-sessions-${props.environment}-${this.account}-${this.region}`;

    const generateReportUrlFunction = new lambda.Function(
      this,
      "GenerateReportUrlFunction",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "generate-report-url.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          SESSION_BUCKET: sessionBucketName,
          PROJECTS_TABLE: props.projectsTable.tableName,
          // Platform-admin content-read confinement (CIT-657 PR 8): the
          // project helpers read the role-gate mode (owned by BackendStack,
          // referenced by deterministic name) for an admin's use of another
          // organisation's project. ENVIRONMENT labels the metric. Unset, the
          // mode resolves to strict.
          ...roleGateModeEnvironment(props.environment),
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(this, "GenerateReportUrlFunctionLogs", {
          retention: logs.RetentionDays.ONE_WEEK,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      },
    );

    generateReportUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject", "s3:ListBucket"],
        resources: [
          `arn:aws:s3:::${sessionBucketName}/*`,
          `arn:aws:s3:::${sessionBucketName}`,
        ],
      }),
    );
    props.projectsTable.grantReadData(generateReportUrlFunction);
    grantRoleGateModeRead(generateReportUrlFunction, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    const generateReportUrlDataSource = makeLambdaDataSource(
      "GenerateReportUrl",
      generateReportUrlFunction,
    );

    makeResolver(
      "GenerateReportDownloadUrlResolver",
      "Query",
      "generateReportDownloadUrl",
      generateReportUrlDataSource,
    );

    // ============================================================
    // Alarms (moved with ProjectResolver — 2 alarms, mirroring the
    // criticalFunctions loop pattern in backend-stack.ts)
    // ============================================================

    new cloudwatch.Alarm(this, "ProjectResolverErrorAlarm", {
      alarmName: `citadel-ProjectResolver-errors-${props.environment}`,
      metric: projectResolverFunction.metricErrors({
        period: cdk.Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "ProjectResolver Lambda error rate exceeded threshold",
        "citadel-ProjectResolver-errors",
      ),
    }).addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    new cloudwatch.Alarm(this, "ProjectResolverThrottleAlarm", {
      alarmName: `citadel-ProjectResolver-throttles-${props.environment}`,
      metric: projectResolverFunction.metricThrottles({
        period: cdk.Duration.minutes(5),
      }),
      threshold: 3,
      evaluationPeriods: 1,
      comparisonOperator:
        cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: describeAlarm(
        "ProjectResolver Lambda throttle rate exceeded threshold",
        "citadel-ProjectResolver-throttles",
      ),
    }).addAlarmAction(new cw_actions.SnsAction(props.alarmTopic));

    // cdk-nag suppressions for this stack's IAM4/IAM5 findings are applied
    // centrally in bin/app.ts via the shared `appLambdaSuppressions` stack
    // loop (same pattern backend/services/arbiter/frontend/gateway use) —
    // no new suppression categories introduced here, per the design's rail
    // 5 requirement.
  }
}
