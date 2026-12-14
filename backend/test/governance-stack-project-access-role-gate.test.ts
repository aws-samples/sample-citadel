/**
 * CIT-657 PR 5 — the governance resolvers that call the project access helpers
 * with access "write" can read the role-gate mode (platform-admin write
 * confinement, utils/platform-admin-confinement.ts):
 *
 *   - each of the five gets ROLE_GATE_PARAMETER (the BackendStack-owned
 *     parameter, referenced by deterministic name) and ENVIRONMENT (the metric
 *     dimension in utils/emf.ts);
 *   - each gets ssm:GetParameter on that one parameter and nothing wider.
 *
 * Unset, the mode resolves to strict, so a missing wiring fails closed; this
 * test pins the wiring so that the mode a deploy seeds is the mode that runs.
 */

import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { GovernanceStack } from "../lib/governance-stack";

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

function createTestStack(): { stack: GovernanceStack; template: Template } {
  const app = new cdk.App();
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
  // CIT-102: GovernanceStackProps now also requires the eval-run tables +
  // executions/conversations tables (eval-runner + eval-conversation-worker
  // wiring). Additive to this CIT-101 test — not otherwise exercised here.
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
  const agentReleaseWriterRole = new iam.Role(
    backendStack,
    "AgentReleaseWriterRole",
    { assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com") },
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

  const alarmTopic = new sns.Topic(backendStack, "AlarmTopic", {
    topicName: "citadel-alarms-test-eval",
  });

  const stack = new GovernanceStack(app, "TestGovernanceStackEval", {
    env: { account: "123456789012", region: "us-east-1" },
    environment: "test",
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
  });

  const template = Template.fromStack(stack);
  return { stack, template };
}

const FUNCTIONS: Array<[string, string]> = [
  ["adr-resolver.handler", "ADRResolverFunction"],
  ["execspec-resolver.handler", "ExecSpecResolverFunction"],
  [
    "interrogation-round-resolver.handler",
    "InterrogationRoundResolverFunction",
  ],
  [
    "agent-design-assessment-resolver.handler",
    "AgentDesignAssessmentResolverFunction",
  ],
  ["program-review-resolver.handler", "ProgramReviewResolverFunction"],
];

const PARAM_ARN =
  "arn:aws:ssm:us-east-1:123456789012:parameter/citadel/authz/role-gate/test";

describe("GovernanceStack — project-access write confinement wiring (CIT-657 PR 5)", () => {
  let template: Template;

  beforeAll(() => {
    ({ template } = createTestStack());
  });

  function lambdaByHandler(handler: string): {
    logicalId: string;
    env: Record<string, unknown>;
    roleRef: string;
  } {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: handler },
    });
    const ids = Object.keys(fns);
    expect(ids).toHaveLength(1);
    const props = fns[ids[0]].Properties as {
      Environment?: { Variables?: Record<string, unknown> };
      Role: { "Fn::GetAtt": string[] };
    };
    return {
      logicalId: ids[0],
      env: props.Environment?.Variables ?? {},
      roleRef: props.Role["Fn::GetAtt"][0],
    };
  }

  function ssmStatementsOf(roleLogicalId: string): unknown[] {
    const out: unknown[] = [];
    const policies = template.findResources("AWS::IAM::Policy");
    for (const p of Object.values(policies)) {
      const props = p.Properties as {
        Roles: Array<{ Ref: string }>;
        PolicyDocument: { Statement: Array<Record<string, unknown>> };
      };
      if (!props.Roles.some((r) => r.Ref === roleLogicalId)) continue;
      for (const st of props.PolicyDocument.Statement) {
        const actions = ([] as unknown[]).concat(st.Action as unknown);
        if (
          actions.some((a) => typeof a === "string" && a.startsWith("ssm:"))
        ) {
          out.push(st);
        }
      }
    }
    return out;
  }

  test.each(FUNCTIONS)(
    "%s is given the role-gate parameter name and the environment name",
    (handler) => {
      const { env } = lambdaByHandler(handler);
      expect(env.ROLE_GATE_PARAMETER).toBe("/citadel/authz/role-gate/test");
      expect(env.ENVIRONMENT).toBe("test");
    },
  );

  test.each(FUNCTIONS)(
    "%s may read the role-gate and live-membership parameters only (two ssm:GetParameter statements, plus the separation-of-duties mode for the execution-specification resolver)",
    (handler) => {
      const { roleRef } = lambdaByHandler(handler);
      const statements = ssmStatementsOf(roleRef);
      // CIT-697: approveExecutionSpecification reads the separation-of-duties
      // mode, the one extra statement, for this handler only.
      const separationOfDuties = handler === "execspec-resolver.handler";
      expect(statements).toHaveLength(separationOfDuties ? 3 : 2);
      if (separationOfDuties) {
        expect(statements).toContainEqual({
          Action: "ssm:GetParameter",
          Effect: "Allow",
          Resource: PARAM_ARN.replace(
            "authz/role-gate",
            "governance/separation-of-duties",
          ),
        });
      }
      expect(statements).toContainEqual({
        Action: "ssm:GetParameter",
        Effect: "Allow",
        Resource: PARAM_ARN,
      });
      // CIT-801: the live check of the shared tenancy primitives.
      expect(statements).toContainEqual({
        Action: "ssm:GetParameter",
        Effect: "Allow",
        Resource: PARAM_ARN.replace("role-gate", "live-membership"),
      });
    },
  );
});
