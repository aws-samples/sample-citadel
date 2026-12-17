import * as cdk from "aws-cdk-lib";
import { aws_appsync as appsyncCfn } from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as iam from "aws-cdk-lib/aws-iam";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import * as bedrockagentcore from "aws-cdk-lib/aws-bedrockagentcore";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as cr from "aws-cdk-lib/custom-resources";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as opensearchserverless from "aws-cdk-lib/aws-opensearchserverless";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import { NagSuppressions } from "./nag-suppressions-compat";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { REGISTRY_GENERATION } from "./registry-generation";
import { ledgerRetentionEnv } from "./ledger-retention-config";
import { datastoreEgressEnv } from "./datastore-egress-config";
import {
  PYTHON_RUNTIME,
  LAMBDA_ARCHITECTURE,
  ECR_PLATFORM,
  NODE_RUNTIME,
} from "./runtime-constants";
import {
  AGENTS_TABLE_GSI_NAME,
  WORKFLOWS_TABLE_ORG_STATUS_INDEX,
} from "./backend-stack";
import { wireLiveMembershipReads } from "./live-membership";

/**
 * Resolve the repo-root `service/` directory regardless of whether this
 * module is loaded from source (`backend/lib/`) via ts-jest or from the
 * compiled output (`backend/dist/lib/`) via `node dist/bin/app.js`.
 *
 * Anchored to `startDir` (always `__dirname`), never `process.cwd()`.
 * Each candidate is checked for existence of a known subdirectory
 * (`hld_pdf_generator`) rather than the bare directory itself, so a stray
 * unrelated `service/` directory elsewhere on disk can't be mistaken for
 * the repo root — this mirrors `resolveArbiterRoot`'s `catalog` subdir
 * check in arbiter-stack.ts, without the prior single-repoRoot escape
 * guard that incorrectly anchored both the source and dist candidates to
 * the same `startDir/../..` root (rejecting the valid dist candidate).
 */
function resolveServiceRoot(startDir: string): string {
  const candidates = [
    path.join(startDir, "..", "..", "service"), // source: backend/lib/ -> repo/service
    path.join(startDir, "..", "..", "..", "service"), // dist:   backend/dist/lib/ -> repo/service
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "hld_pdf_generator"))) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate repo-root service/ directory from ${startDir}. ` +
      `Tried: ${candidates.join(", ")}`,
  );
}
const SERVICE_ROOT = resolveServiceRoot(__dirname);

// The listed US commercial regions. `us-gov-*` and `cn-*` are other partitions.
const US_COMMERCIAL_REGIONS = new Set([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
]);

/**
 * Inference-profile prefix for a LISTED region, else `undefined`.
 *
 * Mirrors arbiter/common/region.py::known_region_prefix EXACTLY so the
 * TypeScript (CDK) and Python (runtime) sides stay consistent; both are tested
 * against arbiter/common/__tests__/region-prefix-cases.json. `us` is returned
 * only for a listed US commercial region: `us-gov-*`, `cn-*` and any region
 * the table does not list return `undefined`, never `us`. The 'au.' profile
 * only exists in ap-southeast-2; every other listed region resolves to its
 * geographic code.
 */
export function crossRegionPrefix(region: string): string | undefined {
  if (US_COMMERCIAL_REGIONS.has(region)) return "us";
  if (region.startsWith("eu-")) return "eu";
  if (region === "ap-southeast-2") return "au";
  if (region.startsWith("ap-")) return "apac";
  if (region.startsWith("me-")) return "me";
  if (region.startsWith("ca-")) return "ca";
  if (region.startsWith("sa-")) return "sa";
  if (region.startsWith("af-")) return "af";
  return undefined;
}

/**
 * Prefix for the bootstrap model ids this stack hands the runtimes: the listed
 * prefix, else `global`. Mirrors arbiter/common/region.py::bootstrap_model_id.
 */
export function bootstrapModelPrefix(region: string): string {
  return crossRegionPrefix(region) ?? "global";
}

export interface ServicesStackProps extends cdk.StackProps {
  environment: string;
  /**
   * Seed the smoke echo tool (SmokeEchoLambdaFunction + registry record).
   * Defaults to true in every environment, prod included: the post-deploy
   * smoke's `test-tool` check needs it wherever it runs.
   */
  smokeFixturesEnabled?: boolean;
  agentEventBus: events.EventBus;
  documentBucket: s3.Bucket;
  // Optional AppSync handles so the intake runtime can call the 4 IAM-only
  // intake post-fabrication mutations over SigV4, and so this stack can host
  // the backing intake-orchestration resolver (attached to BackendStack's API
  // via the L1 CfnDataSource/CfnResolver cross-stack pattern — BackendStack
  // itself sits at CloudFormation's 500-resource ceiling). Plain strings (not
  // constructs) wired from BackendStack in app.ts — ServicesStack already
  // consumes BackendStack outputs, so this adds no new cycle. Optional +
  // conditionally wired so test paths without an API still synthesize.
  appSyncApiArn?: string;
  appSyncApiId?: string;
  appSyncGraphqlUrl?: string;
  // Optional Cognito user pool handles so the intake-orchestration resolver
  // can resolve an org-less project's organization from the project OWNER's
  // `custom:organization` attribute (cognito-idp:AdminGetUser). Plain strings
  // wired from BackendStack in app.ts, mirroring the ArbiterStack
  // `userPoolArn` pattern. Optional + conditionally wired so test paths
  // without a pool still synthesize (the resolver falls back gracefully when
  // USER_POOL_ID is absent).
  userPoolId?: string;
  userPoolArn?: string;
  // CIT-216: the intake-orchestration resolver resolves an org-less
  // project's organization from the project OWNER's membership row
  // (GetItem by the owner's `sub`) in BackendStack's UserOrgMembershipTable,
  // replacing the retired cognito-idp:AdminGetUser `custom:organization`
  // lookup. ServicesStack already consumes BackendStack constructs
  // (agentEventBus, documentBucket), so this adds no new cycle.
  userOrgMembershipTable: dynamodb.ITable;
  // Board task 10c3bf48 (Slice 1): the ARN of the arbiter worker wrapper
  // Lambda (ArbiterStack's WorkerAgentWrapper — fixed functionName
  // `citadel-worker-wrapper-${environment}`). Plain string, not a
  // construct reference: ArbiterStack is instantiated AFTER ServicesStack
  // in app.ts and already depends on it
  // (arbiterStack.addStackDependency(servicesStack)) — a reverse
  // construct reference would create a cycle. app.ts builds this ARN from
  // the fixed name, mirroring the existing `publishHandlerArn` pattern.
  // Optional so test paths without a worker Lambda still synthesize (the
  // testTool resolver wiring below is skipped when absent, identically to
  // the appSyncApiId-gated block it lives beside).
  workerWrapperFunctionArn?: string;
}

export class ServicesStack extends cdk.Stack {
  public readonly sessionMemoryTable: dynamodb.Table;
  public readonly sessionBucket: s3.Bucket;
  /**
   * The smoke echo fixture's runnable Lambda (board task 10c3bf48 Slice 2
   * follow-up). Only constructed when `environment !== 'prod'` — undefined
   * in prod. Exposed so ArbiterStack can grant the worker's execution role
   * `lambda:InvokeFunction` on it (the seeded tool record declares
   * `credentialMode: 'none'`, so the worker invokes it under its own role
   * rather than vended STS credentials).
   */
  public smokeEchoLambdaFunction?: lambda.Function;

  constructor(scope: Construct, id: string, props: ServicesStackProps) {
    super(scope, id, props);
    wireLiveMembershipReads(this, props.environment);

    // CIT-708: a region the prefix table does not list (us-gov-*, cn-*, a new
    // region) has no regional inference profile. The runtimes fall back to
    // `global` profiles for it, never `us`. A token region cannot be judged.
    if (
      !cdk.Token.isUnresolved(this.region) &&
      crossRegionPrefix(this.region) === undefined
    ) {
      cdk.Annotations.of(this).addWarningV2(
        "citadel:unlisted-region-no-inference-prefix",
        `Region ${this.region} has no known inference-profile prefix. The ` +
          `bootstrap model ids use the "global" profile, and the model ` +
          `resolver uses a catalog entry's global profile outside strict ` +
          `data locality, so prompts may leave the region. Under strict data ` +
          `locality the resolver rejects the region. It is never mapped to "us".`,
      );
    }

    // CIT-618: a model id whose inference-profile prefix does not match this
    // stack's region is not invokable here. Warn at synth, never throw: the
    // value may be a deliberate override.
    const regionPrefix = bootstrapModelPrefix(this.region);
    for (const variable of ["AGENT_MODEL", "EXTRACTION_MODEL"]) {
      const value = process.env[variable];
      if (!value) continue;
      const modelPrefix = value.split(".")[0];
      if (modelPrefix !== regionPrefix) {
        cdk.Annotations.of(this).addWarningV2(
          "citadel:agent-model-region-prefix",
          `${variable} "${value}" has inference-profile prefix "${modelPrefix}" ` +
            `but region ${this.region} resolves to prefix "${regionPrefix}". ` +
            `Unset ${variable} to use the region-derived default, or set a ` +
            `model id that starts with "${regionPrefix}.".`,
        );
      }
    }

    const registryId = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/id`,
    );
    const registryArn = ssm.StringParameter.valueForStringParameter(
      this,
      `/citadel/${props.environment}/registry/arn`,
    );

    // Session Memory Table
    this.sessionMemoryTable = new dynamodb.Table(this, "SessionMemoryTable", {
      tableName: `citadel-session-memory-${props.environment}`,
      partitionKey: { name: "p_key", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "s_key", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: "ttl",
    });

    // Session Data Bucket
    const accessLogsBucket = new s3.Bucket(this, "AccessLogsBucket", {
      bucketName: `citadel-services-s3-logs-${props.environment}-${this.account}-${this.region}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
    });

    this.sessionBucket = new s3.Bucket(this, "SessionBucket", {
      bucketName: `citadel-sessions-${props.environment}-${this.account}-${this.region}`,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: "sessions/",
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [
        {
          id: "DeleteOldSessions",
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    // Schemas Bucket for Gateway Target OpenAPI schemas
    const schemasBucket = new s3.Bucket(this, "SchemasBucket", {
      bucketName: `citadel-schemas-${props.environment}-${this.account}-${this.region}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: "schemas/",
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Deploy Confluence OpenAPI schema to S3
    new s3deploy.BucketDeployment(this, "DeployConfluenceSchema", {
      sources: [s3deploy.Source.asset("src/schema")],
      destinationBucket: schemasBucket,
      include: ["confluence-openapi.json"],
    });

    // Cognito User Pool for AgentCore Gateway OAuth
    const gatewayUserPool = new cognito.UserPool(this, "GatewayUserPool", {
      userPoolName: `citadel-gateway-${props.environment}`,
      selfSignUpEnabled: false,
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // cdk-nag: AwsSolutions-COG2 (MFA requirement) is inapplicable to a
    // machine-to-machine OAuth issuer. GatewayUserPool is used solely for
    // client-credentials token exchange by AgentCore Gateway; there is no
    // human login flow to enforce MFA on. Adding MFA would break M2M auth.
    NagSuppressions.addResourceSuppressions(gatewayUserPool, [
      {
        id: "AwsSolutions-COG2",
        reason:
          "GatewayUserPool is a machine-to-machine OAuth 2.0 client_credentials issuer used " +
          "by AgentCore Gateway for token exchange. MFA is inapplicable: there is no human " +
          "login flow against this pool; only signed M2M token requests using clientId + " +
          "clientSecret. Adding MFA would prevent the M2M auth flow from functioning.",
      },
    ]);

    // Cognito Domain for OAuth token endpoint
    const gatewayDomain = gatewayUserPool.addDomain("GatewayDomain", {
      cognitoDomain: {
        domainPrefix: `citadel-gateway-${props.environment}-${cdk.Stack.of(this).account}`,
      },
    });

    // Cognito User Pool Client (M2M) with client credentials flow
    const gatewayClient = gatewayUserPool.addClient("GatewayClient", {
      userPoolClientName: `gateway-m2m-client-${props.environment}`,
      generateSecret: true,
      authFlows: {
        userPassword: false,
        userSrp: false,
        custom: false,
      },
      oAuth: {
        flows: {
          clientCredentials: true,
        },
        scopes: [cognito.OAuthScope.custom("confluence/read")],
      },
    });

    // Resource Server for custom scopes
    const gatewayResourceServer = gatewayUserPool.addResourceServer(
      "GatewayResourceServer",
      {
        identifier: "confluence",
        scopes: [
          {
            scopeName: "read",
            scopeDescription: "Read access to Confluence via Gateway",
          },
        ],
      },
    );

    // Ensure resource server is created before client
    gatewayClient.node.addDependency(gatewayResourceServer);

    // IAM Role for Gateway
    const gatewayRole = new iam.Role(this, "GatewayRole", {
      roleName: `citadel-gateway-role-${props.environment}-${this.region}`,
      path: "/service-role/",
      assumedBy: new iam.ServicePrincipal("bedrock-agentcore.amazonaws.com"),
      description: "Execution role for AgentCore Gateway",
    });

    // AgentCore Gateway (CloudFormation L1 construct)
    const gateway = new bedrockagentcore.CfnGateway(this, "AgentCoreGateway", {
      name: `citadel-gateway-${props.environment}`,
      authorizerType: "CUSTOM_JWT",
      protocolType: "MCP",
      roleArn: gatewayRole.roleArn,
      authorizerConfiguration: {
        customJwtAuthorizer: {
          allowedClients: [gatewayClient.userPoolClientId],
          discoveryUrl: `https://cognito-idp.${cdk.Stack.of(this).region}.amazonaws.com/${gatewayUserPool.userPoolId}/.well-known/openid-configuration`,
        },
      },
    });

    // Gateway Base Policy - GetGateway permission
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "GetGateway",
        effect: iam.Effect.ALLOW,
        actions: ["bedrock-agentcore:GetGateway"],
        resources: [gateway.attrGatewayArn],
      }),
    );

    // Gateway API Key Policy - Workload identity and secrets access
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "GetWorkloadAccessToken",
        effect: iam.Effect.ALLOW,
        actions: ["bedrock-agentcore:GetWorkloadAccessToken"],
        resources: [
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:workload-identity-directory/default`,
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:workload-identity-directory/default/workload-identity/${gateway.name}-*`,
        ],
      }),
    );

    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "GetResourceApiKey",
        effect: iam.Effect.ALLOW,
        actions: ["bedrock-agentcore:GetResourceApiKey"],
        resources: [
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:token-vault/default`,
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:token-vault/default/apikeycredentialprovider/*`,
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:workload-identity-directory/default`,
          `arn:aws:bedrock-agentcore:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:workload-identity-directory/default/workload-identity/${gateway.name}-*`,
        ],
      }),
    );

    // Get Confluence domain from context or use default
    const confluenceDomain =
      this.node.tryGetContext("confluenceDomain") ||
      "snathanausamzn.atlassian.net";

    // Secrets Manager Secret for OAuth credentials (populated by Custom Resource)
    const gatewaySecret = new secretsmanager.Secret(
      this,
      "GatewayOAuthSecret",
      {
        secretName: `citadel/gateway-oauth-${props.environment}`,
        description:
          "OAuth credentials for AgentCore Gateway Confluence integration",
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            client_id: "placeholder",
            client_secret: "placeholder",
            token_url: "placeholder",
            confluence_domain: "placeholder",
          }),
          generateStringKey: "_initial_secret",
        },
      },
    );

    // Ensure gatewaySecret is created after gatewayDomain
    gatewaySecret.node.addDependency(gatewayDomain);

    // Lambda function to fetch Cognito client secret and update Secrets Manager
    const cognitoSecretHandler = new lambda.Function(
      this,
      "CognitoSecretHandler",
      {
        runtime: PYTHON_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "index.handler",
        code: lambda.Code.fromAsset("src/lambda/cognito-secret-handler"),
        timeout: cdk.Duration.seconds(30),
        tracing: lambda.Tracing.ACTIVE, // O-03
        environment: {
          POWERTOOLS_SERVICE_NAME: "citadel", // O-02
          POWERTOOLS_LOG_LEVEL: "INFO",
        },
      },
    );

    // Grant permissions to Lambda
    cognitoSecretHandler.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cognito-idp:DescribeUserPoolClient"],
        resources: [gatewayUserPool.userPoolArn],
      }),
    );

    gatewaySecret.grantWrite(cognitoSecretHandler);

    // Custom Resource to sync Cognito client secret to Secrets Manager
    const cognitoSecretSync = new cr.AwsCustomResource(
      this,
      "CognitoSecretSync",
      {
        onCreate: {
          service: "Lambda",
          action: "invoke",
          parameters: {
            FunctionName: cognitoSecretHandler.functionName,
            Payload: JSON.stringify({
              RequestType: "Create",
              ResourceProperties: {
                UserPoolId: gatewayUserPool.userPoolId,
                ClientId: gatewayClient.userPoolClientId,
                SecretArn: gatewaySecret.secretArn,
                TokenUrl: `https://${gatewayDomain.domainName}.auth.${cdk.Stack.of(this).region}.amazoncognito.com/oauth2/token`,
                ConfluenceDomain: confluenceDomain,
                Version: "2", // Increment to force update
              },
            }),
          },
          physicalResourceId: cr.PhysicalResourceId.of("CognitoSecretSync"),
        },
        onUpdate: {
          service: "Lambda",
          action: "invoke",
          parameters: {
            FunctionName: cognitoSecretHandler.functionName,
            Payload: JSON.stringify({
              RequestType: "Update",
              ResourceProperties: {
                UserPoolId: gatewayUserPool.userPoolId,
                ClientId: gatewayClient.userPoolClientId,
                SecretArn: gatewaySecret.secretArn,
                TokenUrl: `https://${gatewayDomain.domainName}.auth.${cdk.Stack.of(this).region}.amazoncognito.com/oauth2/token`,
                ConfluenceDomain: confluenceDomain,
                Version: "2", // Increment to force update
              },
            }),
          },
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: ["lambda:InvokeFunction"],
            resources: [cognitoSecretHandler.functionArn],
          }),
        ]),
      },
    );

    cognitoSecretSync.node.addDependency(gatewayClient);
    cognitoSecretSync.node.addDependency(gatewaySecret);

    // Grant Gateway role access to read OAuth secret
    gatewaySecret.grantRead(gatewayRole);

    // Grant Gateway role access to bedrock-agentcore-identity secrets
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "GetSecretValue",
        effect: iam.Effect.ALLOW,
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
        ],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:bedrock-agentcore-identity!default/apikey/confluence-${props.environment}-*`,
        ],
      }),
    );

    // Optional: Confluence Integration - Disabled for now
    // To enable: Create SSM parameters as described in CONFLUENCE_SETUP.md
    new cdk.CfnOutput(this, "ConfluenceIntegrationStatus", {
      value: "Disabled - Not configured",
      description: "Confluence integration skipped (optional)",
    });

    // PDF Generator — invoked on-demand when user requests a download
    const pdfGeneratorFunction = new lambda.DockerImageFunction(
      this,
      "HldPdfGenerator",
      {
        functionName: `citadel-pdf-generator-${props.environment}`,
        code: lambda.DockerImageCode.fromImageAsset(
          path.join(SERVICE_ROOT, "hld_pdf_generator"),
          {
            platform: ECR_PLATFORM,
            exclude: ["__pycache__", "*.pyc", ".env", "tests", ".git", "*.md"],
          },
        ),
        timeout: cdk.Duration.minutes(5),
        memorySize: 2048,
        architecture: LAMBDA_ARCHITECTURE,
        description: "Generates PDF from markdown documents on demand",
        tracing: lambda.Tracing.ACTIVE,
        environment: {
          POWERTOOLS_SERVICE_NAME: "citadel",
          POWERTOOLS_LOG_LEVEL: "INFO",
        },
      },
    );

    this.sessionBucket.grantReadWrite(pdfGeneratorFunction);

    // ── Knowledge Base (session documents) ──────────────────────────────────

    const kbCollectionName = `citadel-kb-${props.environment}`;

    const kbEncryptionPolicy = new opensearchserverless.CfnSecurityPolicy(
      this,
      "KbEncryptionPolicy",
      {
        name: `citadel-kb-enc-${props.environment}`,
        type: "encryption",
        policy: JSON.stringify({
          Rules: [
            {
              ResourceType: "collection",
              Resource: [`collection/${kbCollectionName}`],
            },
          ],
          AWSOwnedKey: true,
        }),
      },
    );

    const kbNetworkPolicy = new opensearchserverless.CfnSecurityPolicy(
      this,
      "KbNetworkPolicy",
      {
        name: `citadel-kb-net-${props.environment}`,
        type: "network",
        policy: JSON.stringify([
          {
            Rules: [
              {
                ResourceType: "collection",
                Resource: [`collection/${kbCollectionName}`],
              },
            ],
            AllowFromPublic: true,
          },
        ]),
      },
    );

    const kbCollection = new opensearchserverless.CfnCollection(
      this,
      "KbCollection",
      {
        name: kbCollectionName,
        type: "VECTORSEARCH",
      },
    );
    kbCollection.addResourceDependency(kbEncryptionPolicy);
    kbCollection.addResourceDependency(kbNetworkPolicy);

    // IAM role for the KB
    const kbRole = new iam.Role(this, "KbRole", {
      roleName: `citadel-kb-role-${props.environment}`,
      assumedBy: new iam.ServicePrincipal("bedrock.amazonaws.com"),
    });
    kbRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["aoss:APIAccessAll"],
        resources: [kbCollection.attrArn],
      }),
    );
    kbRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock:InvokeModel"],
        resources: [
          `arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
        ],
      }),
    );
    this.sessionBucket.grantRead(kbRole);
    props.documentBucket.grantRead(kbRole);

    // Lambda role for index creation
    const kbIndexCreatorRole = new iam.Role(this, "KbIndexCreatorRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole",
        ),
      ],
    });
    kbIndexCreatorRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["aoss:APIAccessAll"],
        resources: [kbCollection.attrArn],
      }),
    );

    // Data access policy — grants both KB role and index creator Lambda
    const kbDataAccessPolicy = new opensearchserverless.CfnAccessPolicy(
      this,
      "KbDataAccessPolicy",
      {
        name: `citadel-kb-access-${props.environment}`,
        type: "data",
        policy: JSON.stringify([
          {
            Rules: [
              {
                ResourceType: "collection",
                Resource: [`collection/${kbCollectionName}`],
                Permission: [
                  "aoss:CreateCollectionItems",
                  "aoss:DeleteCollectionItems",
                  "aoss:UpdateCollectionItems",
                  "aoss:DescribeCollectionItems",
                ],
              },
              {
                ResourceType: "index",
                Resource: [`index/${kbCollectionName}/*`],
                Permission: [
                  "aoss:CreateIndex",
                  "aoss:DeleteIndex",
                  "aoss:UpdateIndex",
                  "aoss:DescribeIndex",
                  "aoss:ReadDocument",
                  "aoss:WriteDocument",
                ],
              },
            ],
            Principal: [kbRole.roleArn, kbIndexCreatorRole.roleArn],
          },
        ]),
      },
    );
    kbDataAccessPolicy.addResourceDependency(kbCollection);

    // Custom Resource Lambda — creates the vector index via signed HTTP to AOSS
    const kbIndexCreatorFn = new lambda.Function(this, "KbIndexCreatorFn", {
      runtime: PYTHON_RUNTIME,
      architecture: LAMBDA_ARCHITECTURE,
      handler: "index.handler",
      role: kbIndexCreatorRole,
      timeout: cdk.Duration.minutes(10),
      code: lambda.Code.fromInline(`
import json, urllib3, hashlib, time, boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

INDEX_MAPPING = {
  "settings": {"index": {"knn": True}},
  "mappings": {"properties": {
    "vector":   {"type": "knn_vector", "dimension": 1024, "method": {"name": "hnsw", "space_type": "l2", "engine": "faiss"}},
    "text":     {"type": "text"},
    "metadata": {"type": "text"}
  }}
}

def handler(event, context):
  import cfnresponse
  try:
    if event['RequestType'] == 'Delete':
      cfnresponse.send(event, context, cfnresponse.SUCCESS, {})
      return
    endpoint = event['ResourceProperties']['CollectionEndpoint']
    region   = event['ResourceProperties']['Region']
    session  = boto3.Session()
    creds    = session.get_credentials()
    http     = urllib3.PoolManager()
    body     = json.dumps(INDEX_MAPPING).encode()
    for attempt in range(6):
      try:
        url = f"{endpoint}/session-documents-index"
        req = AWSRequest(method='PUT', url=url, data=body)
        req.headers['Content-Type'] = 'application/json'
        req.headers['x-amz-content-sha256'] = hashlib.sha256(body).hexdigest()
        SigV4Auth(creds, 'aoss', region).add_auth(req)
        r = http.request('PUT', url, headers=dict(req.headers), body=req.body)
        if r.status in [200, 201]: break
        if r.status == 403 and attempt < 5: time.sleep(60); continue
        raise Exception(f"Status {r.status}: {r.data}")
      except Exception as e:
        if attempt < 5: time.sleep(60)
        else: raise
    time.sleep(30)
    cfnresponse.send(event, context, cfnresponse.SUCCESS, {})
  except Exception as e:
    cfnresponse.send(event, context, cfnresponse.FAILED, {'Error': str(e)})
`),
    });

    const kbCreateIndex = new cdk.CustomResource(this, "KbCreateIndex", {
      serviceToken: kbIndexCreatorFn.functionArn,
      properties: {
        CollectionEndpoint: kbCollection.attrCollectionEndpoint,
        Region: this.region,
      },
    });
    kbCreateIndex.node.addDependency(kbDataAccessPolicy);

    // Bedrock Knowledge Base
    const sessionKb = new bedrock.CfnKnowledgeBase(this, "SessionKb", {
      name: `citadel-kb-sessions-${props.environment}`,
      description: "Session documents KB for agent_intake_single",
      roleArn: kbRole.roleArn,
      knowledgeBaseConfiguration: {
        type: "VECTOR",
        vectorKnowledgeBaseConfiguration: {
          embeddingModelArn: `arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
        },
      },
      storageConfiguration: {
        type: "OPENSEARCH_SERVERLESS",
        opensearchServerlessConfiguration: {
          collectionArn: kbCollection.attrArn,
          vectorIndexName: "session-documents-index",
          fieldMapping: {
            vectorField: "vector",
            textField: "text",
            metadataField: "metadata",
          },
        },
      },
    });
    sessionKb.node.addDependency(kbCreateIndex);

    // Custom (inline) data source for agent_intake_single ingest_knowledge_base_documents
    const sessionKbDataSource = new bedrock.CfnDataSource(
      this,
      "SessionKbDataSource",
      {
        knowledgeBaseId: sessionKb.attrKnowledgeBaseId,
        name: "session-documents-inline",
        dataSourceConfiguration: {
          type: "CUSTOM",
        },
      },
    );

    // Publish KB ID to SSM for cross-stack consumption (document-upload-resolver)
    new ssm.StringParameter(this, "KbIdParam", {
      parameterName: `/citadel/knowledge-base-id-${props.environment}`,
      stringValue: sessionKb.attrKnowledgeBaseId,
    });

    // PDF Created Notifier — fires an EventBridge event when a PDF lands in S3
    const pdfCreatedNotifier = new lambda.Function(
      this,
      "HldPdfCreatedNotifierV2",
      {
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "pdf-created-notifier.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          POWERTOOLS_SERVICE_NAME: "citadel",
          POWERTOOLS_LOG_LEVEL: "INFO",
        },
        timeout: cdk.Duration.seconds(30),
        tracing: lambda.Tracing.ACTIVE,
      },
    );

    // Grant EventBridge permissions
    props.agentEventBus.grantPutEventsTo(pdfCreatedNotifier);

    // Add S3 event notification for PDF creation
    this.sessionBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(pdfCreatedNotifier),
      { suffix: "/design/high_level_design.pdf" },
    );

    // ── Server-side Document Ingestion (Phase 1) ────────────────────────────
    // Authoritative jobs table tracking each document's ingestion lifecycle.
    // PK projectId / SK documentKey; GSI 'status-index' lets the poller find
    // non-terminal rows by status. On-demand billing + PITR per conventions.
    const ingestionTable = new dynamodb.Table(this, "DocumentIngestionTable", {
      tableName: `citadel-document-ingestion-${props.environment}`,
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "documentKey", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    ingestionTable.addGlobalSecondaryIndex({
      indexName: "status-index",
      partitionKey: { name: "status", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "updatedAt", type: dynamodb.AttributeType.STRING },
    });

    // Publish the table name for cross-stack consumers (the document-upload
    // resolver in BackendStack reads it as source of truth in a later phase).
    new ssm.StringParameter(this, "DocumentIngestionTableParam", {
      parameterName: `/citadel/document-ingestion-table-${props.environment}`,
      stringValue: ingestionTable.tableName,
    });

    const kbIdParamName = `/citadel/knowledge-base-id-${props.environment}`;
    const dsIdParamName = `/citadel/knowledge-base-datasource-id-${props.environment}`;
    const ssmParamArns = [
      `arn:aws:ssm:${this.region}:${this.account}:parameter${kbIdParamName}`,
      `arn:aws:ssm:${this.region}:${this.account}:parameter${dsIdParamName}`,
    ];

    // ingest-start: S3 ObjectCreated -> create jobs row + start Bedrock ingestion.
    const ingestStartFunction = new lambda.Function(
      this,
      "DocumentIngestStartFunction",
      {
        functionName: `citadel-document-ingest-start-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "document-ingestion-start.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          INGESTION_TABLE: ingestionTable.tableName,
          KB_ID_PARAM: kbIdParamName,
          DS_ID_PARAM: dsIdParamName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          DOCUMENT_BUCKET: props.documentBucket.bucketName,
          POWERTOOLS_SERVICE_NAME: "citadel",
          POWERTOOLS_LOG_LEVEL: "INFO",
        },
        timeout: cdk.Duration.minutes(2),
        memorySize: 256,
        tracing: lambda.Tracing.ACTIVE,
      },
    );

    // ingest-start writes the jobs row...
    ingestionTable.grantWriteData(ingestStartFunction);
    // ...and starts/reads Bedrock ingestion on the session KB (explicitly scoped).
    ingestStartFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "bedrock:IngestKnowledgeBaseDocuments",
          "bedrock:StartIngestionJob",
          "bedrock:GetKnowledgeBaseDocuments",
        ],
        resources: [sessionKb.attrKnowledgeBaseArn],
      }),
    );
    ingestStartFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: ssmParamArns,
      }),
    );
    props.documentBucket.grantRead(ingestStartFunction);

    // Cross-stack S3 notification choice:
    // props.documentBucket is owned by BackendStack and ServicesStack already
    // depends on BackendStack. Calling addEventNotification on the concrete
    // (BackendStack-owned) Bucket would make BackendStack reference this
    // stack's Lambda ARN, creating a circular stack dependency. To avoid that
    // we wire the notification through an IMPORTED reference (fromBucketName),
    // which provisions a BucketNotifications custom resource in THIS stack
    // that calls PutBucketNotificationConfiguration at deploy time — no CFN
    // cross-stack cycle. Caveat: the imported-bucket notifier manages the
    // bucket's notification config; this is safe here because DocumentBucket
    // currently has no other event notifications. If notifications are later
    // added in BackendStack, move this wiring there instead.
    // S3 prefix/suffix filters cannot express the design/planning excludes, so
    // we subscribe to all OBJECT_CREATED events and filter in shouldProcessKey.
    const importedDocumentBucket = s3.Bucket.fromBucketName(
      this,
      "ImportedDocumentBucketForIngest",
      props.documentBucket.bucketName,
    );
    importedDocumentBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(ingestStartFunction),
    );

    // poller: scheduled detection of INDEXED/FAILED + exactly-once trigger.
    // --- Shared per-stack async DLQ (CIT-125 slice A) ----------------------
    // Function-level Lambda DeadLetterConfig, matching governance-notifier's
    // established shape — catches handler-throw drops that Lambda's
    // internal async retry exhausts, which an EventBridge target-level DLQ
    // cannot see. Every consumer Lambda defined in THIS stack sets
    // `deadLetterQueue: servicesAsyncDlq`.
    const servicesAsyncDlq = new cdk.aws_sqs.Queue(this, "ServicesAsyncDlq", {
      queueName: `citadel-services-async-dlq-${props.environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: cdk.aws_sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    const ingestPollerFunction = new lambda.Function(
      this,
      "DocumentIngestPollerFunction",
      {
        functionName: `citadel-document-ingest-poller-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "document-ingestion-poller.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          INGESTION_TABLE: ingestionTable.tableName,
          KB_ID_PARAM: kbIdParamName,
          DS_ID_PARAM: dsIdParamName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          DOCUMENT_BUCKET: props.documentBucket.bucketName,
          MAX_AGE_MS: String(10 * 60 * 1000),
          START_GRACE_MS: String(2 * 60 * 1000),
          ENVIRONMENT: props.environment,
          POWERTOOLS_SERVICE_NAME: "citadel",
          POWERTOOLS_LOG_LEVEL: "INFO",
        },
        timeout: cdk.Duration.minutes(2),
        memorySize: 256,
        tracing: lambda.Tracing.ACTIVE,
        deadLetterQueueEnabled: true,
        deadLetterQueue: servicesAsyncDlq,
      },
    );

    // poller reads/updates jobs rows (table + GSI), reads Bedrock status,
    // emits trigger/failure events, and publishes a failure metric.
    ingestionTable.grantReadWriteData(ingestPollerFunction);
    ingestPollerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "bedrock:IngestKnowledgeBaseDocuments",
          "bedrock:StartIngestionJob",
          "bedrock:GetKnowledgeBaseDocuments",
        ],
        resources: [sessionKb.attrKnowledgeBaseArn],
      }),
    );
    ingestPollerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["ssm:GetParameter"],
        resources: ssmParamArns,
      }),
    );
    ingestPollerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": "Citadel/DocumentIngestion" },
        },
      }),
    );
    props.agentEventBus.grantPutEventsTo(ingestPollerFunction);

    // Scheduled poll every minute (resilient to closed tabs/timeouts).
    const ingestPollRule = new events.Rule(this, "DocumentIngestPollRule", {
      ruleName: `citadel-document-ingest-poll-${props.environment}`,
      description:
        "Polls Bedrock ingestion status and fires the assessment trigger exactly once",
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
    });
    ingestPollRule.addTarget(
      new targets.LambdaFunction(ingestPollerFunction, {
        retryAttempts: 1,
        maxEventAge: cdk.Duration.minutes(5),
      }),
    );

    // --- Health Monitor Lambda (DS-10) ---
    // EventBridge scheduled rule triggers health checks on CONNECTED/ERROR data stores
    const healthMonitorFunction = new lambda.Function(
      this,
      "HealthMonitorFunction",
      {
        functionName: `citadel-health-monitor-${props.environment}`,
        runtime: NODE_RUNTIME,
        architecture: LAMBDA_ARCHITECTURE,
        handler: "health-monitor.handler",
        code: lambda.Code.fromAsset("dist/lambda"),
        environment: {
          DATASTORES_TABLE: `citadel-datastores-${props.environment}`,
          HEALTH_CHECK_BATCH_SIZE: "10",
          POWERTOOLS_SERVICE_NAME: "citadel",
          POWERTOOLS_LOG_LEVEL: "INFO",
          // Connection-test destinations (CIT-858): the same operator
          // allowlist as the data store resolver, so a probe of a stored
          // private data store judges it the way its connect did.
          ...datastoreEgressEnv(),
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 256,
        tracing: lambda.Tracing.ACTIVE,
        deadLetterQueueEnabled: true,
        deadLetterQueue: servicesAsyncDlq,
      },
    );

    // Grant DynamoDB read/write on DATASTORES_TABLE
    healthMonitorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan", "dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/citadel-datastores-${props.environment}`,
        ],
      }),
    );

    // Grant Secrets Manager read for credential retrieval
    healthMonitorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:/citadel/datastores/*`,
        ],
      }),
    );

    // Grant IAM assume role for scoped credentials. The monitor only probes
    // data stores: PolicyManager.assumeScopedRole(id, acct, "datastore")
    // assumes role/citadel-ds-{id}.
    healthMonitorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:AssumeRole"],
        resources: [`arn:aws:iam::${this.account}:role/citadel-ds-*`],
      }),
    );
    healthMonitorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sts:GetCallerIdentity"],
        resources: ["*"],
      }),
    );

    // Store health monitor role ARN in SSM so the datastore resolver can add it
    // as a trusted principal on scoped IAM roles (cross-stack reference)
    new ssm.StringParameter(this, "HealthMonitorRoleParam", {
      parameterName: `/citadel/health-monitor-role-${props.environment}`,
      stringValue: healthMonitorFunction.role!.roleArn,
      description:
        "Health monitor Lambda role ARN for scoped IAM trust policies",
    });

    // EventBridge scheduled rule — every 15 minutes (Req 6.1)
    const healthCheckRule = new events.Rule(this, "HealthCheckScheduleRule", {
      ruleName: `citadel-health-check-${props.environment}`,
      description: "Triggers data store health checks every 15 minutes",
      schedule: events.Schedule.rate(cdk.Duration.minutes(15)),
    });

    healthCheckRule.addTarget(
      new targets.LambdaFunction(healthMonitorFunction, {
        retryAttempts: 1,
        maxEventAge: cdk.Duration.minutes(30),
      }),
    );

    // ================================================================
    // Seed Smoke Echo Tool — every environment
    // ================================================================
    // Registers a registry record for the smoke echo tool with a `lambda`
    // integration binding pointed at SmokeEchoLambdaFunction, then submits
    // it for approval (auto-approved when the registry has autoApproval
    // configured).
    //
    // Seeded in EVERY environment (prod included) under the constant tool
    // id `smoke-echo-tool`, because the post-deploy smoke's `test-tool`
    // check needs a runnable fixture wherever it runs. Without registry
    // autoApproval the record lands PENDING_APPROVAL and an admin approves
    // it once per environment; the seeder never self-approves, and it only
    // adopts or updates a record carrying its own fixture marker. The
    // `smokeFixturesEnabled` prop (default true) is the single switch.
    //
    // Replaces the retired vm-sandbox fixture (board task 10c3bf48 Slice 2
    // — ToolSandboxFunction/ToolsBucket deleted): `deployed-smoke.mjs`'s
    // `test-tool` check runs `testTool` against this tool, so a runnable
    // fixture is still required. `testTool` now dispatches through the
    // worker's governed `invoke_binding("lambda", ...)` path (see
    // `tool-run-resolver.ts`), which invokes SmokeEchoLambdaFunction
    // directly — no code-upload bucket needed.
    const smokeFixturesEnabled = props.smokeFixturesEnabled ?? true;

    if (smokeFixturesEnabled) {
      // --- Smoke Echo Lambda — the lambda-binding target itself ---------
      const smokeEchoLambdaFunction = new lambda.Function(
        this,
        "SmokeEchoLambdaFunction",
        {
          functionName: `citadel-smoke-echo-${props.environment}`,
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "smoke-echo-lambda.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          timeout: cdk.Duration.seconds(10),
          memorySize: 128,
        },
      );
      // Exposed publicly so ArbiterStack can grant the worker's execution
      // role lambda:InvokeFunction on it (see smokeEchoLambdaFunction prop
      // doc comment on ArbiterStackProps).
      this.smokeEchoLambdaFunction = smokeEchoLambdaFunction;

      // Content digest: any edit to the seeder source triggers a re-run.
      // Resolve the source path regardless of whether __dirname is
      // backend/lib/ (source, ts-jest) or backend/dist/lib/ (compiled, CDK).
      const seedSmokeToolSourceFile = (() => {
        const candidates = [
          path.resolve(
            __dirname,
            "..",
            "src",
            "lambda",
            "seed-smoke-echo-tool",
            "index.ts",
          ),
          path.resolve(
            __dirname,
            "..",
            "..",
            "src",
            "lambda",
            "seed-smoke-echo-tool",
            "index.ts",
          ),
        ];
        for (const c of candidates) {
          if (fs.existsSync(c)) return c;
        }
        throw new Error(
          `Cannot locate seed-smoke-echo-tool source from ${__dirname}. Tried: ${candidates.join(", ")}`,
        );
      })();
      const seedSmokeToolDigest = crypto
        .createHash("sha256")
        .update(fs.readFileSync(seedSmokeToolSourceFile))
        .digest("hex");

      const seedSmokeToolFn = new lambda.Function(
        this,
        "SeedSmokeEchoToolFunction",
        {
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "seed-smoke-echo-tool/index.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          timeout: cdk.Duration.minutes(3),
          environment: {
            ENVIRONMENT: props.environment,
            SMOKE_FIXTURES_ENABLED: "true",
            SMOKE_ECHO_FUNCTION_ARN: smokeEchoLambdaFunction.functionArn,
            REGISTRY_ID: registryId,
            REGISTRY_ENABLED: "true",
            REGISTRY_GENERATION,
          },
        },
      );

      // Registry: Create + Get + List + Update + SubmitForApproval
      if (registryArn) {
        seedSmokeToolFn.addToRolePolicy(
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: [
              "agent-registry:CreateRegistryRecord",
              "agent-registry:GetRegistryRecord",
              "agent-registry:ListRegistryRecords",
              "agent-registry:SubmitRegistryRecordForApproval",
              // Update only touches a record carrying the seeder's own
              // fixture marker (checked in the handler before the call).
              "agent-registry:UpdateRegistryRecord",
            ],
            resources: [registryArn, `${registryArn}/*`],
          }),
        );
      }

      const _seedSmokeToolResource = new cdk.CustomResource(
        this,
        "SeedSmokeEchoToolResource",
        {
          serviceToken: seedSmokeToolFn.functionArn,
          properties: {
            Version: "v2.0.0",
            ContentDigest: seedSmokeToolDigest,
            RegistryGeneration: REGISTRY_GENERATION,
            SmokeEchoFunctionArn: smokeEchoLambdaFunction.functionArn,
          },
        },
      );
    }

    // Outputs

    new ssm.StringParameter(this, "KbDataSourceIdParam", {
      parameterName: `/citadel/knowledge-base-datasource-id-${props.environment}`,
      stringValue: sessionKbDataSource.attrDataSourceId,
    });

    new cdk.CfnOutput(this, "SessionKbId", {
      value: sessionKb.attrKnowledgeBaseId,
      description: "Session documents Knowledge Base ID",
    });

    // Agent Intake Single - Runtime
    const agentIntakeSingleRuntime = new bedrockagentcore.Runtime(
      this,
      "AgentIntakeSingleRuntime",
      {
        runtimeName: `agent_intake_single_${props.environment}`,
        agentRuntimeArtifact: bedrockagentcore.AgentRuntimeArtifact.fromAsset(
          path.join(SERVICE_ROOT, "agent_intake_single"),
          {
            platform: ECR_PLATFORM,
            exclude: [
              ".venv",
              ".venv-*",
              "venv",
              "__pycache__",
              "*.pyc",
              "*.pyo",
              ".env",
              ".env.*",
              "logs",
              "tests",
              "tmp",
              ".git",
              "*.md",
            ],
          },
        ),
        description:
          "Agent Intake Single - Agentification consulting (assessment, design, planning)",
        environmentVariables: {
          AWS_REGION: cdk.Stack.of(this).region,
          SESSION_BUCKET: this.sessionBucket.bucketName,
          SESSION_MEMORY_TABLE: this.sessionMemoryTable.tableName,
          EVENT_BUS_NAME: props.agentEventBus.eventBusName,
          KNOWLEDGE_BASE_ID: sessionKb.attrKnowledgeBaseId,
          INLINE_DATA_SOURCE_ID: sessionKbDataSource.attrDataSourceId,
          FABRICATOR_QUEUE_URL: `https://sqs.${cdk.Stack.of(this).region}.amazonaws.com/${cdk.Stack.of(this).account}/citadel-fabricator-queue-${props.environment}`,
          FABRICATION_JOBS_TABLE: `citadel-fabrication-jobs-${props.environment}`,
          AGENT_CONFIG_TABLE: `citadel-agents-${props.environment}`,
          PROJECTS_TABLE: `citadel-projects-${props.environment}`,
          CONVERSATIONS_TABLE: `citadel-conversations-${props.environment}`,
          MODEL_CONFIG_TABLE: `citadel-model-config-${props.environment}`,
          MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
          // Registry id so the intake catalog (list_factory_agents /
          // plan_fabrication) can read fabricated agents from the AgentCore
          // Registry. Conditionally wired, mirroring the fabricator.
          REGISTRY_ID: registryId,
          REGISTRY_GENERATION,
          // AppSync GraphQL endpoint for the SigV4-signed intake
          // post-fabrication mutations. Conditionally wired like REGISTRY_ID.
          ...(props.appSyncGraphqlUrl && {
            APPSYNC_GRAPHQL_URL: props.appSyncGraphqlUrl,
          }),
          AGENT_MODEL:
            process.env.AGENT_MODEL ||
            `${bootstrapModelPrefix(this.region)}.anthropic.claude-sonnet-4-6`,
          EXTRACTION_MODEL:
            process.env.EXTRACTION_MODEL ||
            `${bootstrapModelPrefix(this.region)}.anthropic.claude-haiku-4-5-20251001-v1:0`,
          // LANGFUSE_SECRET_KEY / LANGFUSE_PUBLIC_KEY / LANGFUSE_BASE_URL
          // empty-string pins REMOVED (design §6, decision dc270923):
          // intent is ADOT observability ON (unifying Lambda + AgentCore
          // spans in the Transaction Search-backed viewer), so the
          // runtime-injected ADOT defaults must apply — do NOT set
          // DISABLE_ADOT_OBSERVABILITY either. Verified before removal:
          // `service/agent_intake_single/agent.py`'s Langfuse exporter
          // gate is `if _lf_pk and _lf_sk` — both keys are falsy whether
          // pinned to "" or fully absent from the environment, so
          // absent==empty holds for the gate that matters; the exporter
          // stays un-wired either way (grepped, not assumed).
        },
      },
    );

    this.sessionBucket.grantReadWrite(agentIntakeSingleRuntime);
    this.sessionMemoryTable.grantReadWriteData(agentIntakeSingleRuntime);
    props.agentEventBus.grantPutEventsTo(agentIntakeSingleRuntime);

    // Grant access to projects and conversations tables for phase tracking
    const projectsTable = dynamodb.Table.fromTableName(
      this,
      "ProjectsTableRef",
      `citadel-projects-${props.environment}`,
    );
    const conversationsTable = dynamodb.Table.fromTableName(
      this,
      "ConversationsTableRef",
      `citadel-conversations-${props.environment}`,
    );
    projectsTable.grantReadWriteData(agentIntakeSingleRuntime);
    conversationsTable.grantReadData(agentIntakeSingleRuntime);

    // Grant read-only access to the model config + catalog tables for
    // configurable model selection (falls back to env defaults if absent)
    const modelConfigTable = dynamodb.Table.fromTableName(
      this,
      "ModelConfigTableRef",
      `citadel-model-config-${props.environment}`,
    );
    const modelCatalogTable = dynamodb.Table.fromTableName(
      this,
      "ModelCatalogTableRef",
      `citadel-model-catalog-${props.environment}`,
    );
    modelConfigTable.grantReadData(agentIntakeSingleRuntime);
    modelCatalogTable.grantReadData(agentIntakeSingleRuntime);

    new ssm.StringParameter(this, "IntakeAgentParam", {
      parameterName: `/citadel/agents/agent_intake_single-${props.environment}`,
      stringValue: JSON.stringify({
        agentRuntimeArn: agentIntakeSingleRuntime.agentRuntimeArn,
      }),
    });

    // CIT-689: model invoke is scoped to the families and profiles the other
    // model-invoking roles hold (arbiter-stack.ts supervisor, worker,
    // fabricator and eval judge), never "*". Region stays "*" because a
    // cross-region inference profile (us., eu., apac.) routes to the model in
    // other regions, so the foundation-model ARN of the profile's target can
    // sit outside this stack's region. A model from another vendor family is
    // refused until its prefix is added here.
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          "bedrock:InvokeModel",
          "bedrock:InvokeModelWithResponseStream",
        ],
        resources: [
          `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`,
          `arn:aws:bedrock:*::foundation-model/amazon.*`,
          `arn:aws:bedrock:*:${cdk.Stack.of(this).account}:inference-profile/*`,
        ],
      }),
    );

    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["bedrock:Retrieve", "bedrock:RetrieveAndGenerate"],
        resources: [sessionKb.attrKnowledgeBaseArn],
      }),
    );

    // --- AgentCore Runtime observability grants (design §5, §6; runbook
    // "What the intake container needs before its telemetry appears at
    // all") ------------------------------------------------------------
    // The `EnableLambdaTracing` aspect (tracing-aspect.ts) only visits
    // `lambda.Function` — it does NOT touch this AgentCore Runtime
    // construct, so none of the following were granted before this
    // change. xray:Put*/GetSampling* have no resource-level IAM scoping
    // (same posture as every other un-scopable xray:Put* grant in this
    // stack); covered by the EXISTING
    // "AgentIntakeSingleRuntime/ExecutionRole/DefaultPolicy/Resource"
    // NagSuppression already registered in bin/app.ts (whose comment
    // already anticipates "un-scopable xray:Put* ... + cloudwatch:
    // PutMetricData (namespace-conditioned)" on this exact role) — no new
    // suppression needed here.
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          "xray:PutTraceSegments",
          "xray:PutTelemetryRecords",
          "xray:GetSamplingRules",
          "xray:GetSamplingTargets",
        ],
        resources: ["*"],
      }),
    );

    // cloudwatch:PutMetricData has no resource-level ARN to scope to —
    // least privilege is enforced via the namespace condition instead
    // (mirrors the DocumentIngestion PutMetricData pattern at L888).
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: {
          StringEquals: { "cloudwatch:namespace": "bedrock-agentcore" },
        },
      }),
    );

    // CloudWatch Logs write/describe scoped to the AgentCore-managed log
    // group prefix for this runtime — NOT Resource:* (unlike the two
    // grants above, this API DOES support resource-level scoping).
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogStreams",
        ],
        resources: [
          `arn:aws:logs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:log-group:/aws/bedrock-agentcore/runtimes/*`,
        ],
      }),
    );

    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["events:PutEvents"],
        resources: [props.agentEventBus.eventBusArn],
      }),
    );

    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["sqs:SendMessage"],
        resources: [
          `arn:aws:sqs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:citadel-fabricator-queue-${props.environment}`,
        ],
      }),
    );

    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          "aws-marketplace:Subscribe",
          "aws-marketplace:Unsubscribe",
          "aws-marketplace:ViewSubscriptions",
        ],
        resources: ["*"],
      }),
    );

    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Scan"],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/citadel-agents-${props.environment}`,
        ],
      }),
    );

    // PutItem on the durable fabrication-jobs table (owned by BackendStack)
    // so the intake runtime can write a PENDING row per build agent it
    // enqueues. Referenced by deterministic name + constructed ARN — NOT a
    // cross-stack construct import — because importing the BackendStack table
    // here is unnecessary (deterministic name) and keeps wiring uniform with
    // the other writers. Least privilege: PutItem only.
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:PutItem"],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/citadel-fabrication-jobs-${props.environment}`,
        ],
      }),
    );

    // Read access on the same fabrication-jobs table so the intake runtime's
    // check_fabrication_status tool can poll per-agent build progress
    // (Query by orchestrationId == session id). Kept as a separate statement
    // from the PutItem grant above for auditability of the read/write split.
    agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Query", "dynamodb:GetItem"],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/citadel-fabrication-jobs-${props.environment}`,
        ],
      }),
    );

    // Least-privilege AppSync access for the intake post-fabrication flow:
    // exactly the 4 IAM-only intake mutation field ARNs — never Mutation/*
    // or the whole API. Conditional on the AppSync props (wired from
    // BackendStack in app.ts) so registry-less/test synth paths still work.
    if (props.appSyncApiArn) {
      agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ["appsync:GraphQL"],
          resources: [
            `${props.appSyncApiArn}/types/Mutation/fields/intakeActivateProjectAgents`,
            `${props.appSyncApiArn}/types/Mutation/fields/intakeCreateApp`,
            `${props.appSyncApiArn}/types/Mutation/fields/intakeCreateBlueprint`,
            `${props.appSyncApiArn}/types/Mutation/fields/intakeImportBlueprintToApp`,
          ],
        }),
      );
    }

    // Least-privilege read access to the AgentCore Registry so the intake
    // runtime can list/get fabricated agent records for the factory catalog
    // (list_factory_agents / plan_fabrication). Mirrors the fabricator's
    // registry grant scope in arbiter-stack.ts (ARN + its /* sub-resources).
    // Conditional on registryArn — wired only when a registry exists.
    if (registryArn) {
      agentIntakeSingleRuntime.grantPrincipal.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: [
            "agent-registry:ListRegistryRecords",
            "agent-registry:GetRegistryRecord",
          ],
          resources: [registryArn, `${registryArn}/*`],
        }),
      );
    }

    // ============================================================
    // Intake orchestration resolver — the 4 IAM-only intake
    // post-fabrication mutations (intakeActivateProjectAgents /
    // intakeCreateApp / intakeCreateBlueprint / intakeImportBlueprintToApp)
    // ============================================================
    //
    // Lives HERE (next to the intake runtime it serves), not in
    // BackendStack: BackendStack sits at CloudFormation's 500-resource
    // ceiling, so the Lambda + data source + 4 resolvers attach to the
    // BackendStack-owned API via the same L1 CfnDataSource/CfnResolver
    // cross-stack pattern as arbiter-stack's governance-ui resolver. The
    // string-token props create a one-way ServicesStack → BackendStack
    // dependency, which already exists.
    //
    // The handler is a thin router that delegates to the existing resolver
    // cores, so its env/IAM is the union of the activation (agent-config),
    // app (registry-agent-record) and workflow cores it bundles, plus
    // PROJECTS/CONVERSATIONS read for server-side org/project derivation.
    if (props.appSyncApiId && props.appSyncApiArn) {
      const intakeOrchestrationResolverFn = new lambda.Function(
        this,
        "IntakeOrchestrationResolverFunction",
        {
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "intake-orchestration-resolver.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          environment: {
            // Server-side session→project→org derivation (deterministic
            // names — the tables are BackendStack-owned).
            PROJECTS_TABLE: `citadel-projects-${props.environment}`,
            CONVERSATIONS_TABLE: `citadel-conversations-${props.environment}`,
            // workflow-resolver cores (createWorkflow/publishWorkflow/importBlueprint)
            WORKFLOWS_TABLE: `citadel-workflows-${props.environment}`,
            APPS_TABLE: `citadel-apps-${props.environment}`,
            AGENT_CONFIG_TABLE: `citadel-agents-${props.environment}`,
            // assertAgentBindableToApp (bundled from
            // registry-agent-record-resolver, reached through
            // ensureAppAgentBindings): decides whether organisation ids that
            // differ only by letter case are one organisation
            // (utils/org-identity.ts). Scan-only, see the grant below.
            // Deterministic name: the table is BackendStack-owned.
            ORGANIZATIONS_TABLE: `citadel-organisations-${props.environment}`,
            // Node modelOverride enabled-catalog check inside the bundled
            // createWorkflow/publishWorkflow cores (utils/model-catalog.ts).
            MODEL_CATALOG_TABLE: `citadel-model-catalog-${props.environment}`,
            EVENT_BUS_NAME: props.agentEventBus.eventBusName,
            // registry-backed cores (activateProjectAgents / createApp)
            REGISTRY_ID: registryId,
            REGISTRY_GENERATION,
            REGISTRY_ENABLED: "true",
            AUTHORITY_UNITS_TABLE: `citadel-authority-units-${props.environment}`,
            // Owner-org fallback for org-less project rows (CIT-216,
            // orgSource 'ownerMembership'): GetItem on the membership table
            // by the owner's `sub`. USER_POOL_ID is retained for the
            // username→sub AdminGetUser mapping only.
            USER_ORG_MEMBERSHIP_TABLE: props.userOrgMembershipTable.tableName,
            ...(props.userPoolId && { USER_POOL_ID: props.userPoolId }),
            // Governance activation gate (defaults to 'shadow')
            ENVIRONMENT: props.environment,
            ACCOUNT_ID: cdk.Stack.of(this).account,
            // The four consent-gated mutations write an
            // 'intake-privileged-mutation' ledger row, and the bundled
            // workflow/app cores write approval rows. Deterministic name:
            // the table is ArbiterStack-owned, which is instantiated after
            // this stack (a construct reference would be a cyclic stack
            // dependency).
            GOVERNANCE_LEDGER_TABLE: `citadel-governance-ledger-${props.environment}`,
            // Row TTL: the LEDGER_RETENTION_DAYS setting (CIT-649).
            ...ledgerRetentionEnv(),
          },
          timeout: cdk.Duration.seconds(30),
          // 512MB (from the 128 default): the live triplicate-create
          // incident showed the 128MB resolver pacing its DDB/registry
          // round trips slowly enough to exhaust the 30s timeout.
          memorySize: 512,
          logGroup: new logs.LogGroup(
            this,
            "IntakeOrchestrationResolverFunctionLogs",
            {
              retention: logs.RetentionDays.ONE_WEEK,
              removalPolicy: cdk.RemovalPolicy.DESTROY,
            },
          ),
        },
      );

      // IAM — union of the delegated cores' least-privilege sets, expressed
      // as explicit deterministic-name ARNs (the tables live on
      // BackendStack; construct grants would need cross-stack imports).
      const tableArn = (name: string): string =>
        `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/${name}`;
      // workflows + apps: createWorkflow/importBlueprint Put, publishWorkflow
      // status Update, importBlueprint app Get + workflowIds append,
      // upsertAppMeta Update, plus this resolver's own org-enforcement Gets.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            "dynamodb:GetItem",
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
          ],
          resources: [
            tableArn(`citadel-workflows-${props.environment}`),
            tableArn(`citadel-apps-${props.environment}`),
          ],
        }),
      );
      // Per-app manifest lock (utils/app-manifest-lock.ts): addAppComponent /
      // updateAgentBinding run in this Lambda through ensureAppAgentBindings
      // and take a conditional PutItem lock row on the AppsTable, renew it
      // with UpdateItem (granted above) and release it with an
      // owner-conditional DeleteItem. DeleteItem is granted on the apps table
      // ONLY; without it the release fails and the lock lingers until expiry.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:DeleteItem"],
          resources: [tableArn(`citadel-apps-${props.environment}`)],
        }),
      );
      // intakeCreateApp idempotency guard: findAppBySourceProjectId scans
      // the AppsTable #META mirror for the session's sourceProjectId
      // before creating. Scoped to the apps table ONLY — the workflows
      // table needs no Scan on any intake path.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:Scan"],
          resources: [tableArn(`citadel-apps-${props.environment}`)],
        }),
      );
      // findExistingDraftBlueprint queries OrgStatusIndex on the workflows
      // table (idempotency guard for intakeCreateBlueprint). The index ARN
      // is distinct from the table ARN, so it needs its own grant.
      // queryAppsViaOrgIndex (bundled from registry-agent-record-resolver)
      // queries AppsTable.OrgIndex — grant defensively since the module is
      // part of the Lambda deployment package.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:Query"],
          resources: [
            `${tableArn(`citadel-workflows-${props.environment}`)}/index/${WORKFLOWS_TABLE_ORG_STATUS_INDEX}`,
            `${tableArn(`citadel-apps-${props.environment}`)}/index/OrgIndex`,
          ],
        }),
      );
      // agent-config: verifyAgentsExist reads (Get/BatchGet) + the
      // dual-store healer's creation-only conditional Put
      // (ensureAgentConfigRows) — deliberately NO Update/Delete: existing
      // rows are never modified from this path.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            "dynamodb:GetItem",
            "dynamodb:BatchGetItem",
            "dynamodb:PutItem",
          ],
          resources: [tableArn(`citadel-agents-${props.environment}`)],
        }),
      );
      // Organisations table: Scan-only, like the registry resolver. The table
      // has no index on name, so listing the live organisation names
      // (utils/org-identity.ts) is a scan of one row per organisation. Never
      // written from this function.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:Scan"],
          resources: [tableArn(`citadel-organisations-${props.environment}`)],
        }),
      );
      // Model catalog: GetItem-only for the node modelOverride enabled check
      // (assertEnabledCatalogModel) in the bundled workflow cores.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:GetItem"],
          resources: [tableArn(`citadel-model-catalog-${props.environment}`)],
        }),
      );
      // activateProjectAgents → findProjectAgentRecords issues a Query
      // against the sourceProjectId-index GSI. The index ARN is distinct
      // from the table ARN, so it needs its own grant.
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:Query"],
          resources: [
            `${tableArn(`citadel-agents-${props.environment}`)}/index/${AGENTS_TABLE_GSI_NAME}`,
          ],
        }),
      );
      // NEW relative to the reused cores: server-side orgId/projectId
      // derivation (projects GetItem + conversations Scan by session id).
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:GetItem", "dynamodb:Scan"],
          resources: [
            tableArn(`citadel-projects-${props.environment}`),
            tableArn(`citadel-conversations-${props.environment}`),
          ],
        }),
      );
      // CIT-216: owner-org fallback for org-less project rows reads the
      // project owner's membership row (GetItem by `sub`). Construct grant
      // (not a deterministic-name ARN) — the table is passed as a prop.
      props.userOrgMembershipTable.grantReadData(intakeOrchestrationResolverFn);
      // AdminGetUser is retained ONLY for the username→sub mapping, scoped
      // to exactly the BackendStack user pool (mirrors the ArbiterStack
      // governance-ui-resolver grant). Conditional with the env var above.
      if (props.userPoolArn) {
        intakeOrchestrationResolverFn.addToRolePolicy(
          new iam.PolicyStatement({
            actions: ["cognito-idp:AdminGetUser"],
            resources: [props.userPoolArn],
          }),
        );
      }
      props.agentEventBus.grantPutEventsTo(intakeOrchestrationResolverFn);
      // Ledger audit rows. Explicit PutItem-only statement by deterministic
      // ARN, deliberately NOT grantWriteData (the table is append-only).
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:PutItem"],
          resources: [
            tableArn(`citadel-governance-ledger-${props.environment}`),
          ],
        }),
      );
      // Registry record access for activation (list/get/updateStatus/submit)
      // and app creation (create). Deliberately NARROWER than the general
      // registry-agent-record resolver: no delete path exists here.
      if (registryArn) {
        intakeOrchestrationResolverFn.addToRolePolicy(
          new iam.PolicyStatement({
            actions: [
              "agent-registry:CreateRegistryRecord",
              "agent-registry:UpdateRegistryRecord",
              "agent-registry:UpdateRegistryRecordStatus",
              "agent-registry:SubmitRegistryRecordForApproval",
              "agent-registry:GetRegistryRecord",
              "agent-registry:ListRegistryRecords",
            ],
            resources: [registryArn, `${registryArn}/*`],
          }),
        );
      }
      // US-ARB-014: createApp grants the per-app fabricator authority unit
      // (table lives on ArbiterStack — explicit ARN, same pattern as the
      // registry-agent-record resolver in backend-stack).
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
          resources: [tableArn(`citadel-authority-units-${props.environment}`)],
        }),
      );
      // Governance activation gate rollout flag (read-only; defaults to 'shadow').
      intakeOrchestrationResolverFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: [
            `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/citadel/governance/enforce/${props.environment}`,
            `arn:aws:ssm:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:parameter/citadel/governance/effective_at/${props.environment}`,
          ],
        }),
      );

      // L1 data source + resolvers against the BackendStack-owned API.
      // Mapping-template literals match the L2 lambdaRequest()/lambdaResult()
      // defaults so the runtime payload shape is identical to other
      // resolvers.
      const LAMBDA_REQUEST_MAPPING = `{
  "version": "2017-02-28",
  "operation": "Invoke",
  "payload": $util.toJson($context)
}`;
      const LAMBDA_RESPONSE_MAPPING = `$util.toJson($ctx.result)`;

      const intakeOrchestrationDataSourceRole = new iam.Role(
        this,
        "IntakeOrchestrationDataSourceRole",
        { assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com") },
      );
      intakeOrchestrationResolverFn.grantInvoke(
        intakeOrchestrationDataSourceRole,
      );

      const intakeOrchestrationDataSource = new appsyncCfn.CfnDataSource(
        this,
        "IntakeOrchestrationLambdaDataSource",
        {
          apiId: props.appSyncApiId,
          name: "IntakeOrchestrationLambdaDataSource",
          type: "AWS_LAMBDA",
          serviceRoleArn: intakeOrchestrationDataSourceRole.roleArn,
          lambdaConfig: {
            lambdaFunctionArn: intakeOrchestrationResolverFn.functionArn,
          },
        },
      );

      const intakeOrchestrationFields = [
        "intakeActivateProjectAgents",
        "intakeCreateApp",
        "intakeCreateBlueprint",
        "intakeImportBlueprintToApp",
      ];
      for (const fieldName of intakeOrchestrationFields) {
        const resolver = new appsyncCfn.CfnResolver(
          this,
          `IntakeOrchestration_${fieldName}_Resolver`,
          {
            apiId: props.appSyncApiId,
            typeName: "Mutation",
            fieldName,
            dataSourceName: intakeOrchestrationDataSource.attrName,
            requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
            responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
          },
        );
        resolver.addResourceDependency(intakeOrchestrationDataSource);
      }

      // --- Mutation.testTool → ToolRunResolverFunction → worker wrapper ---
      // Board task 10c3bf48 (Slice 1 cutover, Slice 2 sandbox deletion):
      // the mutation's signature and ToolTestResult shape are unchanged —
      // only the backing Lambda changed, from the ungoverned in-Lambda
      // `vm` sandbox (ToolSandboxFunction, deleted in Slice 2) to a thin
      // resolver that invokes the arbiter worker wrapper Lambda
      // synchronously with a {kind:'tool-run'} request.
      const toolRunResolverFunction = new lambda.Function(
        this,
        "ToolRunResolverFunction",
        {
          functionName: `citadel-tool-run-resolver-${props.environment}`,
          runtime: NODE_RUNTIME,
          architecture: LAMBDA_ARCHITECTURE,
          handler: "tool-run-resolver.handler",
          code: lambda.Code.fromAsset("dist/lambda"),
          environment: {
            TOOLS_CONFIG_TABLE: `citadel-tools-${props.environment}`,
            REGISTRY_ENABLED: "true",
            REGISTRY_ID: registryId,
            REGISTRY_GENERATION,
            ...(props.workerWrapperFunctionArn && {
              WORKER_WRAPPER_FUNCTION_ARN: props.workerWrapperFunctionArn,
            }),
            POWERTOOLS_SERVICE_NAME: "citadel",
            POWERTOOLS_LOG_LEVEL: "INFO",
          },
          // 25s client-side worker-invoke timeout (tool-run-resolver.ts) +
          // headroom for the resolver's own org/auth gate work, still under
          // AppSync's 30s ceiling.
          timeout: cdk.Duration.seconds(28),
          memorySize: 512,
          tracing: lambda.Tracing.ACTIVE,
        },
      );

      // Grant read-only access to the AgentCore Registry (same dual-source
      // tool-config lookup as the former sandbox — resolveToolConfig).
      // Scoped to GetRegistryRecord only: resolveToolConfig's registry path
      // calls registryService.getResource(), which issues exactly one
      // GetRegistryRecordCommand per invocation (backend/src/services/
      // registry-service.ts). It never calls ListRegistryRecords — that API
      // backs only the name-keyed lookup / enumeration-fallback paths in
      // RegistryService, neither of which tool-run-resolver.ts exercises —
      // so ListRegistryRecords is dropped rather than suppressed.
      if (registryArn) {
        toolRunResolverFunction.addToRolePolicy(
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: ["agent-registry:GetRegistryRecord"],
            resources: [registryArn, `${registryArn}/*`],
          }),
        );
      }
      toolRunResolverFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ["dynamodb:GetItem"],
          resources: [
            `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/citadel-tools-${props.environment}`,
          ],
        }),
      );

      // lambda:InvokeFunction SCOPED to exactly the worker wrapper's ARN —
      // no wildcard. This is the only new IAM surface this slice grants on
      // the resolver side; it never gains the sandbox's S3/AssumeRole
      // grants (it invokes the worker, which already vends its own scoped
      // creds — see tool_run_handler.py).
      if (props.workerWrapperFunctionArn) {
        toolRunResolverFunction.addToRolePolicy(
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: ["lambda:InvokeFunction"],
            resources: [props.workerWrapperFunctionArn],
          }),
        );
      }

      const toolRunResolverDataSourceRole = new iam.Role(
        this,
        "ToolRunResolverDataSourceRole",
        { assumedBy: new iam.ServicePrincipal("appsync.amazonaws.com") },
      );
      toolRunResolverFunction.grantInvoke(toolRunResolverDataSourceRole);

      const toolRunResolverDataSource = new appsyncCfn.CfnDataSource(
        this,
        "ToolRunResolverLambdaDataSource",
        {
          apiId: props.appSyncApiId,
          name: "ToolRunResolverLambdaDataSource",
          type: "AWS_LAMBDA",
          serviceRoleArn: toolRunResolverDataSourceRole.roleArn,
          lambdaConfig: {
            lambdaFunctionArn: toolRunResolverFunction.functionArn,
          },
        },
      );

      const testToolResolver = new appsyncCfn.CfnResolver(
        this,
        "TestToolResolver",
        {
          apiId: props.appSyncApiId,
          typeName: "Mutation",
          fieldName: "testTool",
          dataSourceName: toolRunResolverDataSource.attrName,
          requestMappingTemplate: LAMBDA_REQUEST_MAPPING,
          responseMappingTemplate: LAMBDA_RESPONSE_MAPPING,
        },
      );
      testToolResolver.addResourceDependency(toolRunResolverDataSource);
    }

    // ── Outputs ──────────────────────────────────────────────────────────────

    new cdk.CfnOutput(this, "GatewayUserPoolId", {
      value: gatewayUserPool.userPoolId,
    });

    new cdk.CfnOutput(this, "GatewayClientId", {
      value: gatewayClient.userPoolClientId,
    });

    new cdk.CfnOutput(this, "GatewayTokenUrl", {
      value: `https://${gatewayDomain.domainName}.auth.${cdk.Stack.of(this).region}.amazoncognito.com/oauth2/token`,
    });

    new cdk.CfnOutput(this, "GatewaySecretArn", {
      value: gatewaySecret.secretArn,
    });

    new cdk.CfnOutput(this, "GatewayUrl", {
      value: gateway.attrGatewayUrl,
      description: "AgentCore Gateway URL",
    });

    new cdk.CfnOutput(this, "GatewayArn", {
      value: gateway.attrGatewayArn,
      description: "AgentCore Gateway ARN",
    });

    // Extract Gateway ID from ARN (format: arn:aws:bedrock-agentcore:region:account:gateway/GATEWAY_ID)
    const gatewayId = cdk.Fn.select(
      5,
      cdk.Fn.split(":", gateway.attrGatewayArn),
    );
    const gatewayIdFinal = cdk.Fn.select(1, cdk.Fn.split("/", gatewayId));

    new cdk.CfnOutput(this, "GatewayId", {
      value: gatewayIdFinal,
      description: "AgentCore Gateway ID",
    });

    // SSM parameter for Gateway ID (used by BackendStack Lambda at runtime)
    new ssm.StringParameter(this, "GatewayIdParam", {
      parameterName: `/citadel/gateway-id-${props.environment}`,
      stringValue: gatewayIdFinal,
    });

    // Export session table and bucket names for BackendStack resolvers
    new ssm.StringParameter(this, "SessionMemoryTableNameParam", {
      parameterName: `/citadel/session-memory-table-${props.environment}`,
      stringValue: this.sessionMemoryTable.tableName,
    });

    new ssm.StringParameter(this, "SessionMemoryTableArnParam", {
      parameterName: `/citadel/session-memory-table-arn-${props.environment}`,
      stringValue: this.sessionMemoryTable.tableArn,
    });

    new ssm.StringParameter(this, "SessionBucketNameParam", {
      parameterName: `/citadel/session-bucket-${props.environment}`,
      stringValue: this.sessionBucket.bucketName,
    });
  }
}
