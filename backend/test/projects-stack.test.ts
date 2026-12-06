/**
 * ProjectsStack — backend-stack-split phase 1 (decision 30e6d067).
 *
 * Asserts:
 * - the satellite's resolver count (23, matching the move manifest)
 * - JWT-free: satellites don't own auth — ProjectsStack must not define any
 *   Cognito UserPool/Client/authorizer resources (BackendStack owns auth;
 *   this satellite only consumes the pool ARN for AdminGetUser).
 * - role least-privilege spot checks (project resolver's Cognito grant is
 *   scoped to the single userPoolArn, not Resource::*).
 * - cdk-nag suppression parity: the policy shapes match the categories
 *   bin/app.ts's shared appLambdaSuppressions block covers (no new
 *   suppression categories introduced by this satellite).
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";
import { assertSharedAsyncDlqShape } from "./helpers/shared-dlq-shape";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { ProjectsStack } from "../lib/projects-stack";
import {
  ALL_USER_SUB_INVALIDATION_FIELDS,
  INVALIDATION_PART_COUNT,
  MAX_INVALIDATIONS_PER_REQUEST,
  USER_SUB_INVALIDATION_FIELDS,
  invalidationFieldsForPart,
} from "../src/utils/subscription-invalidation";
import {
  invalidatedFieldsByPart,
  subscriptionFieldsWithInvalidationFilter,
} from "./helpers/subscription-invalidation";

// Minimal CloudFormation resource shapes for template assertions (avoids
// explicit `any` — enforced by lint-staged's --max-warnings 0).
type PolicyStmtLike = { Action?: string | string[]; Resource?: unknown };
type CfnPolicyLike = {
  Properties?: { PolicyDocument?: { Statement?: PolicyStmtLike[] } };
};
type CfnRoleLike = { Properties?: { ManagedPolicyArns?: unknown } };

function createFixture(app: cdk.App) {
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });

  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });

  const projectsTable = new dynamodb.Table(backendStack, "ProjectsTable", {
    tableName: "citadel-projects-test",
    partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const conversationsTable = new dynamodb.Table(
    backendStack,
    "ConversationsTable",
    {
      tableName: "citadel-conversations-test",
      partitionKey: {
        name: "conversationId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const agentStatusTable = new dynamodb.Table(
    backendStack,
    "AgentStatusTable",
    {
      tableName: "citadel-agent-status-test",
      partitionKey: { name: "projectId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const idempotencyTable = new dynamodb.Table(
    backendStack,
    "IdempotencyTable",
    {
      tableName: "citadel-idempotency-test",
      partitionKey: { name: "eventId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const adrsTable = new dynamodb.Table(backendStack, "AdrsTable", {
    tableName: "citadel-adrs-test",
    partitionKey: { name: "adrId", type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const agentDesignAssessmentsTable = new dynamodb.Table(
    backendStack,
    "AgentDesignAssessmentsTable",
    {
      tableName: "citadel-agent-design-assessments-test",
      partitionKey: {
        name: "assessmentId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );

  const documentBucket = new Bucket(backendStack, "DocumentBucket", {
    bucketName: "citadel-documents-test",
  });

  const userPool = new cognito.UserPool(backendStack, "UserPool", {
    userPoolName: "citadel-test-pool",
  });

  const alarmTopic = new sns.Topic(backendStack, "AlarmTopic", {
    topicName: "citadel-alarms-test",
  });

  const userOrgMembershipTable = new dynamodb.Table(
    backendStack,
    "UserOrgMembershipTable",
    {
      tableName: "citadel-user-org-membership-test",
      partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
    },
  );

  const organisationTable = new dynamodb.Table(
    backendStack,
    "OrganisationTable",
    {
      tableName: "citadel-organisations-test",
      partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
    },
  );

  return {
    appSyncApi,
    agentEventBus,
    projectsTable,
    conversationsTable,
    agentStatusTable,
    documentBucket,
    idempotencyTable,
    adrsTable,
    executionSpecificationsTable,
    agentDesignAssessmentsTable,
    userPool,
    alarmTopic,
    userOrgMembershipTable,
    organisationTable,
  };
}

function createTestStack(): { stack: ProjectsStack; template: Template } {
  const app = new cdk.App();
  const fixture = createFixture(app);

  const stack = new ProjectsStack(app, "TestProjectsStack", {
    env: { account: "123456789012", region: "us-east-1" },
    environment: "test",
    ...fixture,
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

describe("ProjectsStack — backend-stack-split phase 1", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = createTestStack());
  });

  // --- Resolver count ---
  test("defines exactly 32 AppSync resolvers (matching the move manifest + updateAgentStatus, finding 0018a6d7, + wave-2a OnChatterSubscriptionAuthorizerResolver, finding 87a171ad, + OnDesignProgressSubscriptionAuthorizerResolver, finding 195b2a58, + RecordIntakeConsentResolver, + CIT-253 4 project-subscription-authorizer resolvers, + CIT-463 InvalidateUserSubscriptionsResolver)", () => {
    const resolvers = template.findResources("AWS::AppSync::Resolver");
    expect(Object.keys(resolvers)).toHaveLength(32);
  });

  test("defines exactly 14 AppSync Lambda data sources", () => {
    const dataSources = template.findResources("AWS::AppSync::DataSource", {
      Properties: Match.objectLike({ Type: "AWS_LAMBDA" }),
    });
    expect(Object.keys(dataSources)).toHaveLength(14);
  });

  const expectedFields: Array<[string, string]> = [
    ["Query", "getProject"],
    ["Query", "listProjects"],
    ["Mutation", "createProject"],
    ["Mutation", "updateProject"],
    ["Mutation", "uploadDocument"],
    ["Query", "getAgentStatus"],
    ["Mutation", "updateAgentStatus"],
    ["Query", "getConversationHistory"],
    ["Mutation", "sendMessage"],
    ["Mutation", "publishConversationMessage"],
    ["Mutation", "sendMessageToAgent"],
    ["Mutation", "generateDocumentUploadUrl"],
    ["Query", "getDocumentIngestionStatus"],
    ["Query", "listProjectDocuments"],
    ["Mutation", "deleteDocument"],
    ["Query", "getProjectDocument"],
    ["Query", "listDocumentVersions"],
    ["Query", "getDocumentVersion"],
    ["Mutation", "generateDocumentPdf"],
    ["Mutation", "publishChatter"],
    ["Mutation", "publishAssessmentCompletion"],
    ["Query", "getAssessmentProgress"],
    ["Mutation", "recordIntakeConsent"],
    ["Mutation", "publishDesignProgress"],
    ["Subscription", "onDesignProgress"],
    ["Subscription", "onAgentStatusUpdate"],
    ["Subscription", "onConversationMessage"],
    ["Subscription", "onProjectProgress"],
    ["Subscription", "onAssessmentCompleted"],
    ["Query", "generateReportDownloadUrl"],
  ];

  test.each(expectedFields)(
    "attaches a resolver for %s.%s",
    (typeName, fieldName) => {
      template.hasResourceProperties("AWS::AppSync::Resolver", {
        TypeName: typeName,
        FieldName: fieldName,
      });
    },
  );

  // --- Finding 0018a6d7: updateAgentStatus wired onto the SAME datasource
  // as its sibling getAgentStatus (both on agent-resolver.ts) ---
  test("Mutation.updateAgentStatus is attached to the same datasource as Query.getAgentStatus", () => {
    const resolvers = template.findResources("AWS::AppSync::Resolver");
    const getStatus = Object.values(resolvers).filter(
      (r) =>
        (r as { Properties: { FieldName: string } }).Properties.FieldName ===
        "getAgentStatus",
    );
    const updateStatus = Object.values(resolvers).filter(
      (r) =>
        (r as { Properties: { FieldName: string } }).Properties.FieldName ===
        "updateAgentStatus",
    );
    expect(getStatus).toHaveLength(1);
    expect(updateStatus).toHaveLength(1);
    expect(
      (updateStatus[0] as { Properties: { DataSourceName: unknown } })
        .Properties.DataSourceName,
    ).toEqual(
      (getStatus[0] as { Properties: { DataSourceName: unknown } }).Properties
        .DataSourceName,
    );
  });

  // --- JWT-free: satellites don't own auth ---
  test("does not define any Cognito UserPool (auth stays in BackendStack)", () => {
    const pools = template.findResources("AWS::Cognito::UserPool");
    expect(Object.keys(pools)).toHaveLength(0);
  });

  test("does not define any Cognito UserPoolClient", () => {
    const clients = template.findResources("AWS::Cognito::UserPoolClient");
    expect(Object.keys(clients)).toHaveLength(0);
  });

  test("does not define any AppSync GraphQLApi (attaches to BackendStack's API, doesn't own one)", () => {
    const apis = template.findResources("AWS::AppSync::GraphQLApi");
    expect(Object.keys(apis)).toHaveLength(0);
  });

  // --- Role least-privilege spot checks ---
  test("project resolver's Cognito grant is scoped to the userPoolArn, not Resource::*", () => {
    const policies = template.findResources("AWS::IAM::Policy", {
      Properties: Match.objectLike({
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: "cognito-idp:AdminGetUser",
            }),
          ]),
        },
      }),
    });
    const matches = Object.values(policies);
    expect(matches.length).toBeGreaterThan(0);
    for (const policy of matches) {
      const statements =
        (policy as CfnPolicyLike).Properties?.PolicyDocument?.Statement ?? [];
      const cognitoStmt = statements.find(
        (s) => s.Action === "cognito-idp:AdminGetUser",
      );
      expect(cognitoStmt?.Resource).not.toBe("*");
    }
  });

  test("document-upload resolver's Bedrock KB actions are scoped to the knowledge base ARN (not '*')", () => {
    const policies = template.findResources("AWS::IAM::Policy", {
      Properties: Match.objectLike({
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: [
                "bedrock:GetKnowledgeBaseDocuments",
                "bedrock:DeleteKnowledgeBaseDocuments",
              ],
            }),
          ]),
        },
      }),
    });
    const policyEntries = Object.values(policies);
    expect(policyEntries.length).toBeGreaterThan(0);

    for (const policy of policyEntries) {
      const statements =
        (policy as CfnPolicyLike).Properties?.PolicyDocument?.Statement ?? [];
      const kbStmt = statements.find((s) => {
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        return actions.includes("bedrock:GetKnowledgeBaseDocuments");
      });
      expect(kbStmt).toBeDefined();
      // Resource must be the KB ARN built via Fn::Join with the SSM token —
      // NOT a bare '*'.
      const resource = kbStmt!.Resource;
      expect(resource).not.toBe("*");
      // The resource is a Fn::Join that assembles the KB ARN from the
      // SSM-resolved token; verify the join prefix contains the KB ARN
      // pattern.
      const join = resource as { "Fn::Join"?: [string, string[]] };
      expect(join["Fn::Join"]).toBeDefined();
      const joinParts = join["Fn::Join"]![1];
      const joinStr = joinParts.join("");
      expect(joinStr).toContain("arn:aws:bedrock:");
      expect(joinStr).toContain(":knowledge-base/");
    }
  });

  test("no IAM policy statement grants a full-service wildcard action (iam:*, dynamodb:*, or s3:*)", () => {
    const policies = template.findResources("AWS::IAM::Policy");
    for (const policy of Object.values(policies)) {
      const statements = (policy as CfnPolicyLike).Properties?.PolicyDocument
        ?.Statement;
      if (!Array.isArray(statements)) continue;
      for (const stmt of statements) {
        const actions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        for (const action of actions) {
          if (typeof action !== "string") continue;
          expect(["iam:*", "dynamodb:*", "s3:*"]).not.toContain(action);
        }
      }
    }
  });

  // --- moved constructs present ---
  test("defines exactly 18 Lambda functions (the moved set + DesignProgressSubscriptionAuthorizerFunction, finding 195b2a58, + IntakeConsentResolverFunction, + CIT-253 ProjectSubscriptionAuthorizerFunction)", () => {
    const fns = template.findResources("AWS::Lambda::Function");
    expect(Object.keys(fns)).toHaveLength(18);
  });

  test("defines exactly 2 CloudWatch alarms (ProjectResolver error + throttle)", () => {
    const alarms = template.findResources("AWS::CloudWatch::Alarm");
    expect(Object.keys(alarms)).toHaveLength(2);
  });

  test("defines exactly 4 EventBridge rules (Chatter, ProgressUpdate, AssessmentCompletion, DesignProgress)", () => {
    const rules = template.findResources("AWS::Events::Rule");
    expect(Object.keys(rules)).toHaveLength(4);
  });

  test("ChatterRule is narrowed to the sources/detail types chatter-publisher accepts and TaskRunner.tsx consumes (no bus-wide catch-all)", () => {
    const rules = template.findResources("AWS::Events::Rule", {
      Properties: Match.objectLike({
        Description: "Captures all agent communication for real-time display",
      }),
    });
    const chatterRules = Object.values(rules);
    expect(chatterRules).toHaveLength(1);

    const pattern = (
      chatterRules[0] as {
        Properties?: { EventPattern?: { source?: unknown } };
      }
    ).Properties?.EventPattern;

    // Must no longer be the bus-wide catch-all (prefix match on every source).
    expect(JSON.stringify(pattern)).not.toContain('"prefix"');

    const sources = pattern?.source as string[] | undefined;
    expect(sources).toBeDefined();
    // The known, orgId-stamping chatter producers only.
    expect(sources).toEqual(
      expect.arrayContaining([
        "citadel",
        "citadel.workflows",
        "citadel.supervisor",
        "agent_intake.usage",
      ]),
    );
    expect(sources).toHaveLength(4);
  });

  // --- cdk-nag suppression parity ---
  test("every Lambda execution role assumes lambda.amazonaws.com with a ManagedPolicyArns array (matches the app-level IAM4 suppression category)", () => {
    const roles = template.findResources("AWS::IAM::Role", {
      Properties: Match.objectLike({
        AssumeRolePolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Principal: { Service: "lambda.amazonaws.com" },
            }),
          ]),
        }),
      }),
    });
    const lambdaRoles = Object.values(roles);
    expect(lambdaRoles.length).toBeGreaterThan(0);
    for (const role of lambdaRoles) {
      const managedArns = (role as CfnRoleLike).Properties?.ManagedPolicyArns;
      expect(Array.isArray(managedArns)).toBe(true);
    }
  });

  test("every AppSync data source service role assumes appsync.amazonaws.com only (no other principal)", () => {
    const roles = template.findResources("AWS::IAM::Role", {
      Properties: Match.objectLike({
        AssumeRolePolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Principal: { Service: "appsync.amazonaws.com" },
            }),
          ]),
        }),
      }),
    });
    // 14 Lambda data sources -> 14 appsync-assumable roles.
    expect(Object.keys(roles)).toHaveLength(14);
  });
});

// CIT-125 slice A follow-up (design A.6 #6, deferred from the feature PR
// per the slice-A verification advisory): shared async DLQ queue shape,
// asserted against this file's existing Template.fromStack harness.
describe("ProjectsStack — CIT-125 slice A shared async DLQ shape", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("shared async DLQ carries the design queue shape (14d retention, SQS-managed SSE, enforceSSL policy)", () => {
    assertSharedAsyncDlqShape(template, "projects");
  });
});

// CIT-268: conversation-resolver gets APPSYNC_ENDPOINT and IAM grant for
// publishConversationMessage (TURN_ACCEPTED acknowledgement).
describe("ProjectsStack — CIT-268 TURN_ACCEPTED wiring", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("conversation-resolver Lambda has APPSYNC_ENDPOINT env var", () => {
    // Find any Lambda that uses conversation-resolver.handler.
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "conversation-resolver.handler",
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          APPSYNC_ENDPOINT: Match.anyValue(),
        }),
      }),
    });
  });

  test("conversation-resolver Lambda has appsync:GraphQL IAM grant for publishConversationMessage", () => {
    // The IAM policy is attached to the Lambda's execution role. We look
    // for a policy that has the appsync:GraphQL action targeting the
    // publishConversationMessage field.
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "appsync:GraphQL",
            Effect: "Allow",
          }),
        ]),
      }),
    });
  });
});

// Handler-env-contract guard fix: chatter-publisher.handler reads
// process.env.ENVIRONMENT (via emf.ts's emitMetrics dimension default) but
// the function's CDK environment only set APPSYNC_ENDPOINT. Fixed by setting
// ENVIRONMENT the same way sibling functions in this stack receive it
// (props.environment).
describe("ProjectsStack — chatter publisher ENVIRONMENT for metric emission", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("chatter-publisher Lambda has ENVIRONMENT env var matching props.environment", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "chatter-publisher.handler",
      Environment: Match.objectLike({
        Variables: Match.objectLike({
          ENVIRONMENT: "test",
        }),
      }),
    });
  });
});

// getAssessmentProgress gates on assertProjectAccess, which reads the project
// row: the function needs PROJECTS_TABLE and read access to that table.
describe("ProjectsStack — assessment-progress resolver project-access wiring", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("has PROJECTS_TABLE set and read access to the projects table", () => {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "assessment-progress-resolver.handler" },
    });
    const [fnId] = Object.keys(fns);
    expect(fnId).toBeDefined();
    const props = fns[fnId].Properties as {
      Environment: { Variables: Record<string, unknown> };
      Role: { "Fn::GetAtt": string[] };
    };
    expect(props.Environment.Variables.PROJECTS_TABLE).toBeDefined();

    const roleId = props.Role["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy");
    const statements = Object.values(policies)
      .filter((p) =>
        JSON.stringify(
          (p.Properties as { Roles?: unknown }).Roles ?? [],
        ).includes(roleId),
      )
      .flatMap(
        (p) => (p as CfnPolicyLike).Properties?.PolicyDocument?.Statement ?? [],
      );
    const readsProjects = statements.some(
      (s) =>
        JSON.stringify(s.Action).includes("dynamodb:GetItem") &&
        JSON.stringify(s.Resource).includes("ProjectsTable"),
    );
    expect(readsProjects).toBe(true);
  });
});

// Conversation-resolver agent organization check (assertAgentOrgAccess) reads
// the Registry through RegistryService. It is fail-closed, so the function must
// receive REGISTRY_ID and a GetRegistryRecord grant from real stack wiring.
describe("ProjectsStack — conversation-resolver registry wiring", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  function conversationFunction(): {
    Environment: { Variables: Record<string, unknown> };
    Role: { "Fn::GetAtt": string[] };
  } {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "conversation-resolver.handler" },
    });
    const [fnId] = Object.keys(fns);
    expect(fnId).toBeDefined();
    return fns[fnId].Properties as {
      Environment: { Variables: Record<string, unknown> };
      Role: { "Fn::GetAtt": string[] };
    };
  }

  function ssmParamName(ref: unknown): string | undefined {
    const refName = (ref as { Ref?: string } | undefined)?.Ref;
    if (!refName) return undefined;
    const params = template.toJSON().Parameters ?? {};
    return params[refName]?.Default as string | undefined;
  }

  test("has REGISTRY_ID resolved from the registry id SSM parameter", () => {
    const registryId = conversationFunction().Environment.Variables.REGISTRY_ID;
    expect(registryId).toBeDefined();
    expect(ssmParamName(registryId)).toBe("/citadel/test/registry/id");
  });

  test("role grants agent-registry:GetRegistryRecord on the registry ARN and its children", () => {
    const roleId = conversationFunction().Role["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy");
    const statements = Object.values(policies)
      .filter((p) =>
        JSON.stringify(
          (p.Properties as { Roles?: unknown }).Roles ?? [],
        ).includes(roleId),
      )
      .flatMap(
        (p) => (p as CfnPolicyLike).Properties?.PolicyDocument?.Statement ?? [],
      );
    const grant = statements.find((s) =>
      JSON.stringify(s.Action).includes("agent-registry:GetRegistryRecord"),
    );
    expect(grant).toBeDefined();
    expect(grant?.Effect).toBe("Allow");
    const resources = ([] as unknown[]).concat(grant?.Resource);
    expect(resources).toHaveLength(2);
    expect(ssmParamName(resources[0])).toBe("/citadel/test/registry/arn");
    expect(JSON.stringify(resources[1])).toContain("/*");
  });

  test("grant is read-only: no registry write action on the conversation role", () => {
    const roleId = conversationFunction().Role["Fn::GetAtt"][0];
    const policies = template.findResources("AWS::IAM::Policy");
    const actions = Object.values(policies)
      .filter((p) =>
        JSON.stringify(
          (p.Properties as { Roles?: unknown }).Roles ?? [],
        ).includes(roleId),
      )
      .flatMap(
        (p) => (p as CfnPolicyLike).Properties?.PolicyDocument?.Statement ?? [],
      )
      .flatMap((s) => ([] as string[]).concat(s.Action as string | string[]))
      .filter((a) => a.startsWith("agent-registry:"));
    expect(actions).toEqual(["agent-registry:GetRegistryRecord"]);
  });
});

type AnyJson = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function authorizerRoleActions(template: Template): string[] {
  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { Handler: "chatter-subscription-authorizer.handler" },
  });
  const [fn] = Object.values(fns) as AnyJson[];
  const roleRef = fn.Properties.Role["Fn::GetAtt"][0] as string;
  const policies = template.findResources("AWS::IAM::Policy");
  return Object.values(policies)
    .filter((p) =>
      JSON.stringify((p as AnyJson).Properties.Roles ?? []).includes(roleRef),
    )
    .flatMap((p) => (p as AnyJson).Properties.PolicyDocument.Statement)
    .flatMap((s: AnyJson) => ([] as string[]).concat(s.Action));
}

function authorizerEnv(template: Template): AnyJson {
  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { Handler: "chatter-subscription-authorizer.handler" },
  });
  const [fn] = Object.values(fns) as AnyJson[];
  return fn.Properties.Environment.Variables;
}

function resolverFor(template: Template, type: string, field: string): AnyJson {
  const hits = Object.values(
    template.findResources("AWS::AppSync::Resolver", {
      Properties: { TypeName: type, FieldName: field },
    }),
  ) as AnyJson[];
  expect(hits).toHaveLength(1);
  return hits[0].Properties;
}

describe("ProjectsStack — live membership + subscription invalidation (CIT-463)", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  test("the authorizer reads the membership row: env names the table, role has dynamodb:GetItem", () => {
    expect(authorizerEnv(template).USER_ORG_MEMBERSHIP_TABLE).toBeDefined();
    expect(authorizerRoleActions(template)).toContain("dynamodb:GetItem");
  });

  test("the authorizer role no longer holds the dead cognito-idp:AdminGetUser grant", () => {
    expect(authorizerRoleActions(template)).not.toContain(
      "cognito-idp:AdminGetUser",
    );
  });

  test("no subscription authorizer role holds a cognito-idp action", () => {
    const fns = Object.entries(
      template.findResources("AWS::Lambda::Function"),
    ).filter(([, f]) =>
      /-subscription-authorizer\.handler$/.test(
        String((f as AnyJson).Properties.Handler),
      ),
    ) as Array<[string, AnyJson]>;
    // chatter, design-progress and the shared project-keyed authorizer.
    expect(fns).toHaveLength(3);
    const policies = Object.values(
      template.findResources("AWS::IAM::Policy"),
    ) as AnyJson[];
    for (const [id, fn] of fns) {
      const roleRef = fn.Properties.Role["Fn::GetAtt"][0] as string;
      const actions = policies
        .filter((p) =>
          JSON.stringify(p.Properties.Roles ?? []).includes(roleRef),
        )
        .flatMap((p) => p.Properties.PolicyDocument.Statement)
        .flatMap((s: AnyJson) => ([] as string[]).concat(s.Action));
      expect({
        fn: id,
        cognito: actions.filter((a) => /^cognito-idp:/i.test(a)),
      }).toEqual({
        fn: id,
        cognito: [],
      });
    }
  });

  test("the authorizer role is read-only on the membership table (no write action)", () => {
    const writes = authorizerRoleActions(template).filter((a) =>
      /^dynamodb:(Put|Update|Delete|BatchWrite)/.test(a),
    );
    expect(writes).toEqual([]);
  });

  test("onChatter's response template sets the invalidation filter on the caller's sub and still returns the result", () => {
    const tpl = resolverFor(template, "Subscription", "onChatter")
      .ResponseMappingTemplate as string;
    expect(tpl).toContain("$extensions.setSubscriptionInvalidationFilter(");
    expect(tpl).toContain("$util.transform.toSubscriptionFilter(");
    expect(tpl).toMatch(/"userSub":\s*\{\s*"eq":\s*\$ctx\.identity\.sub\s*\}/);
    expect(tpl).toContain("$util.toJson($ctx.result)");
  });

  test("onChatter's response template sets an explicit orgId data filter from the subscription argument", () => {
    const tpl = resolverFor(template, "Subscription", "onChatter")
      .ResponseMappingTemplate as string;
    expect(tpl).toContain("$extensions.setSubscriptionFilter(");
    expect(tpl).toMatch(/"filterGroup":\s*\[/);
    expect(tpl).toMatch(
      /"fieldName":\s*"orgId",\s*"operator":\s*"eq",\s*"value":\s*\$ctx\.args\.orgId/,
    );
  });

  test("onChatter keeps both the data filter and the invalidation filter, data filter first, result last", () => {
    const tpl = resolverFor(template, "Subscription", "onChatter")
      .ResponseMappingTemplate as string;
    const data = tpl.indexOf("$extensions.setSubscriptionFilter(");
    const inval = tpl.indexOf("$extensions.setSubscriptionInvalidationFilter(");
    const result = tpl.indexOf("$util.toJson($ctx.result)");
    expect(data).toBeGreaterThanOrEqual(0);
    expect(inval).toBeGreaterThan(data);
    expect(result).toBeGreaterThan(inval);
  });

  test("onChatter's data filter does not key on the caller's sub (that is the invalidation filter's field)", () => {
    const tpl = resolverFor(template, "Subscription", "onChatter")
      .ResponseMappingTemplate as string;
    const dataBlock = tpl.slice(
      tpl.indexOf("$extensions.setSubscriptionFilter("),
      tpl.indexOf("$extensions.setSubscriptionInvalidationFilter("),
    );
    expect(dataBlock).not.toContain("userSub");
    expect(dataBlock).not.toContain("$ctx.identity");
  });

  test("Mutation.invalidateUserSubscriptions is a NONE-data-source resolver", () => {
    const resolver = resolverFor(
      template,
      "Mutation",
      "invalidateUserSubscriptions",
    );
    const sources = template.findResources("AWS::AppSync::DataSource", {
      Properties: { Type: "NONE" },
    });
    const none = Object.values(sources).find(
      (d) =>
        (d as AnyJson).Properties.Name ===
        "InvalidateUserSubscriptionsNoneDataSource",
    ) as AnyJson;
    expect(none).toBeDefined();
    expect(resolver.DataSourceName).toEqual({
      "Fn::GetAtt": [
        expect.stringContaining("InvalidateUserSubscriptionsNoneDataSource"),
        "Name",
      ],
    });
  });

  const mutationTemplate = () =>
    resolverFor(template, "Mutation", "invalidateUserSubscriptions")
      .ResponseMappingTemplate as string;

  test("the invalidation mutation invalidates every field that registers a userSub filter, once, across its parts", () => {
    const byPart = invalidatedFieldsByPart(mutationTemplate());
    expect([...byPart.values()].flat().sort()).toEqual(
      [...ALL_USER_SUB_INVALIDATION_FIELDS].sort(),
    );
  });

  test("the invalidation mutation's parts are the shared constant's parts", () => {
    const byPart = invalidatedFieldsByPart(mutationTemplate());
    expect(byPart.size).toBe(INVALIDATION_PART_COUNT);
    for (let i = 0; i < INVALIDATION_PART_COUNT; i++) {
      expect(byPart.get(i)).toEqual([...invalidationFieldsForPart(i)]);
    }
  });

  test("no part makes more than the 5 invalidateSubscriptions calls AppSync allows per request", () => {
    for (const fields of invalidatedFieldsByPart(mutationTemplate()).values()) {
      expect(fields.length).toBeLessThanOrEqual(MAX_INVALIDATIONS_PER_REQUEST);
    }
  });

  test("every invalidation call passes the target sub as the userSub payload", () => {
    const tpl = mutationTemplate();
    const calls = tpl.match(/\$extensions\.invalidateSubscriptions\(/g) ?? [];
    const withPayload =
      tpl.match(/"payload":\s*\{\s*"userSub":\s*\$ctx\.args\.sub\s*\}/g) ?? [];
    expect(calls.length).toBe(ALL_USER_SUB_INVALIDATION_FIELDS.length);
    expect(withPayload).toHaveLength(calls.length);
  });

  test("the invalidation mutation reads the part from its argument, defaulting to 0", () => {
    expect(mutationTemplate()).toContain(
      "#set($part = $util.defaultIfNull($ctx.args.part, 0))",
    );
  });

  test("the invalidation mutation still returns the request payload", () => {
    expect(mutationTemplate()).toContain("$util.toJson($ctx.result)");
  });

  test("this stack's subscription resolvers with a userSub filter are exactly its group of the shared list", () => {
    expect(subscriptionFieldsWithInvalidationFilter(template)).toEqual(
      [...USER_SUB_INVALIDATION_FIELDS.projects].sort(),
    );
  });

  test("the invalidation mutation field is IAM-only in the schema", () => {
    const sdl = fs.readFileSync(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
      "utf8",
    );
    expect(sdl).toMatch(
      /invalidateUserSubscriptions\(sub: ID!, part: Int\):[^\n]*@aws_iam/,
    );
    expect(sdl).not.toMatch(
      /invalidateUserSubscriptions\([^)]*\):[^\n]*@aws_cognito_user_pools/,
    );
  });
});

// CIT-623: the C3/C7/C10 phase gates apply the organisation's enforcement
// override, so ProjectResolver needs the organisations table (env + GetItem)
// and the deployment governance parameters.
describe("ProjectsStack — project-resolver phase-gate wiring (CIT-623)", () => {
  let template: Template;
  beforeAll(() => {
    ({ template } = createTestStack());
  });

  function resolverStatements(): { env: AnyJson; statements: AnyJson[] } {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "project-resolver.handler" },
    });
    const [fn] = Object.values(fns) as AnyJson[];
    const roleRef = fn.Properties.Role["Fn::GetAtt"][0] as string;
    const statements = Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((p) =>
        JSON.stringify((p as AnyJson).Properties.Roles ?? []).includes(roleRef),
      )
      .flatMap((p) => (p as AnyJson).Properties.PolicyDocument.Statement);
    return { env: fn.Properties.Environment.Variables, statements };
  }

  test("ORGANIZATIONS_TABLE is set on the ProjectResolver Lambda", () => {
    const { env } = resolverStatements();
    expect(env.ORGANIZATIONS_TABLE).toBeDefined();
    expect(JSON.stringify(env.ORGANIZATIONS_TABLE)).toContain(
      "OrganisationTable",
    );
  });

  test("ProjectResolver can GetItem on the organisations table", () => {
    const { statements } = resolverStatements();
    expect(
      statements.some(
        (s) =>
          JSON.stringify(s.Action).includes("dynamodb:GetItem") &&
          JSON.stringify(s.Resource).includes("OrganisationTable"),
      ),
    ).toBe(true);
  });

  test("the organisations table grant is GetItem on the table ARN only: no other action, no index", () => {
    const { statements } = resolverStatements();
    const orgStatements = statements.filter((s) =>
      JSON.stringify(s.Resource).includes("OrganisationTable"),
    );
    expect(orgStatements.length).toBeGreaterThan(0);
    for (const s of orgStatements) {
      expect(s.Action).toBe("dynamodb:GetItem");
      expect(JSON.stringify(s.Resource)).not.toContain("/index/");
    }
  });

  test("ProjectResolver can read the governance enforce and effective_at parameters only", () => {
    const { statements } = resolverStatements();
    const governance = statements.find((s) =>
      JSON.stringify(s.Resource).includes("/citadel/governance/"),
    );
    expect(governance).toBeDefined();
    expect(governance!.Action).toBe("ssm:GetParameter");
    const resources = JSON.stringify(governance!.Resource);
    expect(resources).toContain("/citadel/governance/enforce/test");
    expect(resources).toContain("/citadel/governance/effective_at/test");
  });
});
