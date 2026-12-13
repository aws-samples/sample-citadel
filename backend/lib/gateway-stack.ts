import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import {
  boundaryEnvironment,
  roleMintingStatements,
} from "./permissions-boundaries";
import { REGISTRY_GENERATION } from "./registry-generation";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import {
  grantRoleGateModeRead,
  roleGateModeEnvironment,
} from "./role-gate-mode";
import { LAMBDA_ARCHITECTURE, NODE_RUNTIME } from "./runtime-constants";
import {
  APP_API_INVOKE_BURST_LIMIT_ENV,
  APP_API_INVOKE_RATE_LIMIT_ENV,
  DEFAULT_INVOKE_BURST_LIMIT,
  DEFAULT_INVOKE_RATE_LIMIT,
} from "../src/utils/app-api-throttle";

export interface GatewayStackProps extends cdk.StackProps {
  environment: string;
  appsTable: dynamodb.ITable;
  eventBus: events.IEventBus;
  idempotencyTable: dynamodb.ITable;
  // Legacy agents table (finding: publishApp's getLegacyAgentRow fallback
  // returns null and silently skips every unresolved bound agent when this
  // is unset — same table backendStack exposes to agent-config-resolver /
  // workflow-resolver via AGENT_CONFIG_TABLE).
  agentConfigTable: dynamodb.ITable;
  /** Tag-policy enforcement: read-only access to the organisations table. */
  organisationTable: dynamodb.ITable;
  /**
   * Read-only here: the publish handler loads the app's sourceProjectId
   * project and emits intake.progress.updated only when it belongs to the
   * same organisation as the app.
   */
  projectsTable: dynamodb.ITable;
  /**
   * Steady-state requests per second allowed on `POST /invoke` of each
   * per-app HTTP API (CIT-570). AWS WAF cannot attach to HTTP APIs, so the
   * publish handler throttles the route when it creates the stage. Applies to
   * apps published after the change. Default 100.
   */
  appApiInvokeRateLimit?: number;
  /** Burst size for the same route; must be at least the rate. Default 200. */
  appApiInvokeBurstLimit?: number;
}

function requirePositiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `GatewayStack ${name} must be a positive integer (got ${value}).`,
    );
  }
  return value;
}

export class GatewayStack extends cdk.Stack {
  public readonly authorizerFunction: lambda.Function;
  public readonly publishHandler: lambda.Function;
  public readonly metricsHandler: lambda.Function;

  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);

    const invokeRateLimit = requirePositiveInteger(
      "appApiInvokeRateLimit",
      props.appApiInvokeRateLimit ?? DEFAULT_INVOKE_RATE_LIMIT,
    );
    const invokeBurstLimit = requirePositiveInteger(
      "appApiInvokeBurstLimit",
      props.appApiInvokeBurstLimit ??
        Math.max(DEFAULT_INVOKE_BURST_LIMIT, invokeRateLimit),
    );
    if (invokeBurstLimit < invokeRateLimit) {
      throw new Error(
        `GatewayStack appApiInvokeBurstLimit (${invokeBurstLimit}) must be at least appApiInvokeRateLimit (${invokeRateLimit}).`,
      );
    }

    const registryId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/id`,
    );
    const registryArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/arn`,
    );

    // Shared Lambda authorizer (one per environment, used by all per-app APIs)
    this.authorizerFunction = new lambda.Function(this, "AppApiAuthorizer", {
      runtime: NODE_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "app-api-authorizer.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      environment: {
        APPS_TABLE: props.appsTable.tableName,
        ENVIRONMENT: props.environment,
      },
      timeout: cdk.Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "AppApiAuthorizerLogs", {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // API key HMAC pepper (getApiKeyPepper in api-key-hash.ts): the
    // authorizer verifies incoming keys against the HMAC digest, so it needs
    // read access to the SecureString pepper. Mirrors the governance-flag
    // ssm:GetParameter grant pattern in backend-stack.ts (~lines 1452-1463),
    // plus kms:Decrypt since this parameter is a SecureString encrypted with
    // the AWS-managed SSM key (no dedicated CMK exists for this parameter).
    this.authorizerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/${props.environment}/app-api-key-pepper`,
        ],
      }),
    );
    this.authorizerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [`arn:aws:kms:${this.region}:${this.account}:alias/aws/ssm`],
      }),
    );

    // IAM role for API Gateway → EventBridge integration (per-app APIs use this to put events)
    const apiGwEventBridgeRole = new iam.Role(this, "ApiGwEventBridgeRole", {
      roleName: `citadel-apigw-eb-${props.environment}`,
      assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
    });
    props.eventBus.grantPutEventsTo(apiGwEventBridgeRole);

    // Publish handler — orchestrates API Gateway provisioning
    this.publishHandler = new lambda.Function(this, "AppPublishHandler", {
      functionName: `citadel-app-publish-handler-${props.environment}`,
      runtime: NODE_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "app-publish-handler.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      environment: {
        APPS_TABLE: props.appsTable.tableName,
        // CIT-557: PolicyManager sets this boundary on every role it mints.
        ...boundaryEnvironment(["agent"], this.account, props.environment),
        EVENT_BUS_NAME: props.eventBus.eventBusName,
        ENVIRONMENT: props.environment,
        AUTHORIZER_FUNCTION_ARN: this.authorizerFunction.functionArn,
        IDEMPOTENCY_TABLE: props.idempotencyTable.tableName,
        APIGW_EVENTBRIDGE_ROLE_ARN: apiGwEventBridgeRole.roleArn,
        // Owner gate (finding 13a58234): the handler fetches the app's
        // Registry manifest via RegistryService before any
        // provisioning/teardown, gated at requiredRole='owner' via the
        // shared assertManifestAccess (registry-agent-record-resolver.ts).
        REGISTRY_ID: registryId,
        REGISTRY_GENERATION,
        // Platform-admin write confinement (CIT-657 PR 6): the owner gate
        // reads the role-gate mode (owned by BackendStack, referenced by
        // deterministic name) when an admin publishes another organisation's
        // app. ENVIRONMENT (above) labels the metric. Unset, the mode
        // resolves to strict.
        ROLE_GATE_PARAMETER: roleGateModeEnvironment(props.environment)
          .ROLE_GATE_PARAMETER,
        // Legacy agents table lookup (getLegacyAgentRow) — without this,
        // every bound agent unresolved in the Registry silently fails the
        // publish approval-gate check instead of falling back correctly.
        AGENT_CONFIG_TABLE: props.agentConfigTable.tableName,
        // Tag-policy enforcement: reads the caller's organisation policy row.
        ORGANIZATIONS_TABLE: props.organisationTable.tableName,
        // sourceProjectId org check before emitting intake.progress.updated.
        PROJECTS_TABLE: props.projectsTable.tableName,
        // publishApp writes an 'app-publish-approval' ledger row.
        // Deterministic name: the table is ArbiterStack-owned, which is
        // instantiated after this stack (a construct reference would be a
        // cyclic stack dependency).
        GOVERNANCE_LEDGER_TABLE: `citadel-governance-ledger-${props.environment}`,
        // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
        ...ledgerRetentionEnv(),
        // Route throttling for each per-app HTTP API's POST /invoke (CIT-570).
        [APP_API_INVOKE_RATE_LIMIT_ENV]: String(invokeRateLimit),
        [APP_API_INVOKE_BURST_LIMIT_ENV]: String(invokeBurstLimit),
      },
      timeout: cdk.Duration.seconds(120),
      logGroup: new logs.LogGroup(this, "AppPublishHandlerLogs", {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // Metrics handler — aggregates API Gateway access logs
    this.metricsHandler = new lambda.Function(this, "AppMetricsHandler", {
      runtime: NODE_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "app-metrics-handler.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      environment: {
        APPS_TABLE: props.appsTable.tableName,
      },
      timeout: cdk.Duration.seconds(60),
      logGroup: new logs.LogGroup(this, "AppMetricsHandlerLogs", {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // --- DynamoDB Permissions ---
    // appsTable read/write to all three Lambdas
    props.appsTable.grantReadWriteData(this.authorizerFunction);
    props.appsTable.grantReadWriteData(this.publishHandler);
    // Ledger audit row for publishApp. Explicit PutItem-only statement by
    // deterministic ARN, deliberately NOT grantWriteData (append-only table).
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:PutItem"],
        resources: [
          `arn:aws:dynamodb:${this.region}:${this.account}:table/citadel-governance-ledger-${props.environment}`,
        ],
      }),
    );
    props.appsTable.grantReadWriteData(this.metricsHandler);

    // eventBus put events to publish handler
    props.eventBus.grantPutEventsTo(this.publishHandler);
    // Platform-admin write confinement (CIT-657 PR 6): read the role-gate
    // mode parameter only.
    grantRoleGateModeRead(this.publishHandler, {
      environment: props.environment,
      region: this.region,
      account: this.account,
    });

    // idempotencyTable read/write to publish handler
    props.idempotencyTable.grantReadWriteData(this.publishHandler);

    // agentConfigTable read-only to publish handler — legacy fallback
    // lookups only (getLegacyAgentRow), matches workflowResolverFunction's
    // grantReadData in registry-stack.ts.
    props.agentConfigTable.grantReadData(this.publishHandler);
    // Tag-policy enforcement: read-only access to the organisations table.
    props.organisationTable.grantReadData(this.publishHandler);
    // GetItem-only: single keyed project lookup for the org-match check.
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [props.projectsTable.tableArn],
      }),
    );

    // --- Publish Handler: API Gateway management permissions ---
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "apigateway:POST",
          "apigateway:GET",
          "apigateway:DELETE",
          "apigateway:PUT",
          "apigateway:PATCH",
        ],
        resources: ["arn:aws:apigateway:*::/apis*"],
      }),
    );

    // --- Publish Handler: IAM role management for scoped agent roles ---
    // Creating a role or writing its policy needs the agent boundary
    // (CIT-557). The EventBridge role is a stack-owned role the handler only
    // reads and passes, so it never receives the minting actions.
    for (const statement of roleMintingStatements({
      family: "agent",
      account: this.account,
      environment: props.environment,
      managementActions: [
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:TagRole",
        "iam:GetRole",
        "iam:PassRole",
      ],
      extraManagementResources: [apiGwEventBridgeRole.roleArn],
    })) {
      this.publishHandler.addToRolePolicy(statement);
    }

    // --- Publish Handler: STS permissions ---
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/citadel-agent-*`],
      }),
    );
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:GetCallerIdentity"],
        resources: ["*"],
      }),
    );

    // --- Publish Handler: CloudWatch Logs permissions for API Gateway access logging ---
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "logs:CreateLogGroup",
          "logs:DescribeLogGroups",
          "logs:DeleteLogGroup",
          "logs:PutRetentionPolicy",
          "logs:CreateLogDelivery",
          "logs:GetLogDelivery",
          "logs:UpdateLogDelivery",
          "logs:DeleteLogDelivery",
          "logs:ListLogDeliveries",
          "logs:PutResourcePolicy",
          "logs:DescribeResourcePolicies",
        ],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`],
      }),
    );
    // DescribeLogGroups and log delivery APIs require wildcard resource
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "logs:DescribeLogGroups",
          "logs:CreateLogDelivery",
          "logs:GetLogDelivery",
          "logs:UpdateLogDelivery",
          "logs:DeleteLogDelivery",
          "logs:ListLogDeliveries",
          "logs:PutResourcePolicy",
          "logs:DescribeResourcePolicies",
        ],
        resources: ["*"],
      }),
    );

    // --- Publish Handler: API key HMAC pepper (hashApiKey in api-key-hash.ts) ---
    // The publish handler hashes newly issued/rotated keys at publish time, so
    // it needs the same SecureString read + KMS decrypt as the authorizer.
    // Mirrors the governance-flag ssm:GetParameter grant pattern in
    // backend-stack.ts (~lines 1452-1463).
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/${props.environment}/app-api-key-pepper`,
        ],
      }),
    );
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["kms:Decrypt"],
        resources: [`arn:aws:kms:${this.region}:${this.account}:alias/aws/ssm`],
      }),
    );

    // --- Publish Handler: Lambda permissions for authorizer configuration ---
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:AddPermission", "lambda:RemovePermission"],
        resources: [this.authorizerFunction.functionArn],
      }),
    );

    // --- Publish Handler: governance enforcement mode (publish/attach
    // approval gate reads the rollout flag via getGovernanceEnforce).
    // Mirrors the governance-flag ssm:GetParameter grant pattern in
    // backend-stack.ts (~lines 1160-1170) / services-stack.ts (~line 1526).
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/enforce/${props.environment}`,
          `arn:aws:ssm:${this.region}:${this.account}:parameter/citadel/governance/effective_at/${props.environment}`,
        ],
      }),
    );

    // --- Publish Handler: Registry read grant (finding 13a58234) ---
    // Least-privilege READ-ONLY: the owner gate calls
    // RegistryService.getResource('agent', appId) to fetch the app's
    // manifest before any provisioning/teardown. GetRegistryRecord only —
    // no ListRegistryRecords/write actions, since this handler never lists
    // or mutates Registry records. Mirrors the registryArn grant
    // pattern in arbiter-stack.ts (supervisor/worker/fabricator Lambdas).
    this.publishHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["agent-registry:GetRegistryRecord"],
        resources: [registryArn, `${registryArn}/*`],
      }),
    );

    // --- SSM Parameter: Export authorizer function ARN for per-app API Gateway configuration ---
    new ssm.StringParameter(this, "AuthorizerFunctionArnParam", {
      parameterName: `/citadel/authorizer-arn-${props.environment}`,
      stringValue: this.authorizerFunction.functionArn,
      description: "Shared Lambda authorizer ARN for per-app API Gateways",
    });
  }
}
