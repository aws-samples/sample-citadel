/**
 * Role gate wiring (utils/write-gate.ts, utils/role-gate-mode.ts) for the two
 * ProjectsStack resolvers that gate through the "project" write category:
 *
 *   - conversation-resolver  (sendMessage, sendMessageToAgent)
 *   - intake-consent-resolver (recordIntakeConsent)
 *
 * The mode parameter `/citadel/authz/role-gate/<env>` is owned by BackendStack
 * and referenced here by deterministic name, as the project and document-upload
 * resolvers do. Each function needs the name in ROLE_GATE_PARAMETER (an unset
 * name reads as strict, so a missing env var would block every caller) and a
 * read-only ssm:GetParameter grant on exactly that parameter. The "project"
 * category needs no registry read: the app-role check that needs
 * REGISTRY_ID + agent-registry:GetRegistryRecord belongs to the "workflow"
 * category only.
 */

import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as appsync from "aws-cdk-lib/aws-appsync";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

import { ProjectsStack } from "../lib/projects-stack";

type Json = Record<string, unknown>;

describe("ProjectsStack — role gate wiring for the resolvers that gate or confine", () => {
  const account = "123456789012";
  const region = "us-east-1";
  const PARAM_NAME = "/citadel/authz/role-gate/test";
  const PARAM_ARN = `arn:aws:ssm:${region}:${account}:parameter${PARAM_NAME}`;

  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const backendStack = new cdk.Stack(app, "MockBackendStack", {
      env: { account, region },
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
        partitionKey: {
          name: "projectId",
          type: dynamodb.AttributeType.STRING,
        },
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

    const stack = new ProjectsStack(app, "TestProjectsStackRoleGateWiring", {
      environment: "test",
      env: { account, region },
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
      alarmTopic: new sns.Topic(backendStack, "AlarmTopic", {
        topicName: "citadel-alarms-test",
      }),
      userOrgMembershipTable: new dynamodb.Table(
        backendStack,
        "UserOrgMembershipTable",
        {
          tableName: "citadel-user-org-membership-test",
          partitionKey: { name: "sub", type: dynamodb.AttributeType.STRING },
        },
      ),
      organisationTable: new dynamodb.Table(backendStack, "OrganisationTable", {
        tableName: "citadel-organisations-test",
        partitionKey: { name: "orgId", type: dynamodb.AttributeType.STRING },
      }),
    });
    template = Template.fromStack(stack);
  });

  /** The synthesized Lambda function resource for a handler. */
  function functionByHandler(handler: string): Json {
    const hit = Object.values(template.findResources("AWS::Lambda::Function"))
      .map((r) => r as Json)
      .find((r) => (r.Properties as Json).Handler === handler);
    if (!hit) throw new Error(`no function with handler ${handler}`);
    return hit;
  }

  /** Statements of every IAM::Policy attached to the function's role. */
  function roleStatements(handler: string): Json[] {
    const fn = functionByHandler(handler);
    const roleRef = ((fn.Properties as Json).Role as Json)["Fn::GetAtt"] as [
      string,
      string,
    ];
    return Object.values(template.findResources("AWS::IAM::Policy"))
      .map((p) => p as Json)
      .filter((p) =>
        (((p.Properties as Json).Roles as Json[]) ?? []).some(
          (r) => r.Ref === roleRef[0],
        ),
      )
      .flatMap(
        (p) =>
          (((p.Properties as Json).PolicyDocument as Json)
            .Statement as Json[]) ?? [],
      );
  }

  const actionsOf = (st: Json): string[] =>
    ([] as string[]).concat((st.Action as string | string[]) ?? []);

  const HANDLERS = [
    "conversation-resolver.handler",
    "intake-consent-resolver.handler",
    // CIT-584: updateAgentStatus runs the gate (project kind, CIT-599).
    "agent-resolver.handler",
    // CIT-657 PR 7: a platform admin's chatter subscribe reads the mode.
    "chatter-subscription-authorizer.handler",
    // CIT-657 PR 8: a platform admin's read of project content reads the
    // mode (assertProjectAccess, access "content-read"), so these five
    // read-only handlers are wired as the writers are.
    "document-resolver.handler",
    "assessment-progress-resolver.handler",
    "design-progress-subscription-authorizer.handler",
    "project-subscription-authorizer.handler",
    "generate-report-url.handler",
  ];

  test.each(HANDLERS)(
    "%s has ROLE_GATE_PARAMETER set to the parameter name",
    (handler) => {
      const env = (
        (functionByHandler(handler).Properties as Json).Environment as Json
      ).Variables as Json;
      expect(env.ROLE_GATE_PARAMETER).toBe(PARAM_NAME);
    },
  );

  test.each(HANDLERS)(
    "%s has ENVIRONMENT set (the metric dimension)",
    (handler) => {
      const env = (
        (functionByHandler(handler).Properties as Json).Environment as Json
      ).Variables as Json;
      expect(env.ENVIRONMENT).toBe("test");
    },
  );

  test.each(HANDLERS)(
    "%s can read exactly the role-gate parameter from SSM, with no wildcard",
    (handler) => {
      const reads = roleStatements(handler).filter(
        (st) =>
          st.Effect === "Allow" &&
          actionsOf(st).includes("ssm:GetParameter") &&
          JSON.stringify(st.Resource).includes("authz/role-gate"),
      );
      expect(reads).toHaveLength(1);
      expect(actionsOf(reads[0])).toEqual(["ssm:GetParameter"]);
      expect(reads[0].Resource).toBe(PARAM_ARN);
    },
  );

  test.each(HANDLERS)("%s cannot write the role-gate parameter", (handler) => {
    const writes = roleStatements(handler).some((st) =>
      actionsOf(st).some((a) => /^ssm:(Put|Delete)Parameter/.test(a)),
    );
    expect(writes).toBe(false);
  });

  test("the intake-consent resolver can read the projects table, which the gate's tenant check needs", () => {
    const reads = roleStatements("intake-consent-resolver.handler").some(
      (st) =>
        actionsOf(st).includes("dynamodb:GetItem") &&
        JSON.stringify(st.Resource).includes("citadel-projects-test"),
    );
    expect(reads).toBe(true);
  });

  // The conversation resolver's grant references the table construct, so the
  // synthesized resource is a GetAtt on the mock stack's ProjectsTable.
  test("the conversation resolver keeps its projects-table read for the gate's tenant check", () => {
    const reads = roleStatements("conversation-resolver.handler").some(
      (st) =>
        actionsOf(st).includes("dynamodb:GetItem") &&
        JSON.stringify(st.Resource).includes("ProjectsTable"),
    );
    expect(reads).toBe(true);
  });

  // CIT-551: the gate reads the caller's live role from the membership row,
  // behind the live-membership mode parameter (owned by BackendStack).
  describe("live role (CIT-551)", () => {
    const LIVE_PARAM_NAME = "/citadel/authz/live-membership/test";
    const LIVE_PARAM_ARN = `arn:aws:ssm:${region}:${account}:parameter${LIVE_PARAM_NAME}`;
    const GATE_HANDLERS = [
      "project-resolver.handler",
      "conversation-resolver.handler",
      "document-upload-resolver.handler",
      "intake-consent-resolver.handler",
      "agent-resolver.handler",
    ];

    test.each(GATE_HANDLERS)(
      "%s names the live-membership parameter, the membership table and the environment",
      (handler) => {
        const env = (
          (functionByHandler(handler).Properties as Json).Environment as Json
        ).Variables as Json;
        expect(env.LIVE_MEMBERSHIP_PARAMETER).toBe(LIVE_PARAM_NAME);
        expect(env.USER_ORG_MEMBERSHIP_TABLE).toBeDefined();
        expect(env.ENVIRONMENT).toBe("test");
      },
    );

    test.each(GATE_HANDLERS)(
      "%s can read exactly the live-membership parameter, with no wildcard",
      (handler) => {
        const reads = roleStatements(handler).filter(
          (st) =>
            st.Effect === "Allow" &&
            actionsOf(st).includes("ssm:GetParameter") &&
            JSON.stringify(st.Resource).includes("authz/live-membership"),
        );
        expect(reads).toHaveLength(1);
        expect(actionsOf(reads[0])).toEqual(["ssm:GetParameter"]);
        expect(reads[0].Resource).toBe(LIVE_PARAM_ARN);
      },
    );

    test.each(GATE_HANDLERS)(
      "%s can GetItem on the membership table and cannot write it",
      (handler) => {
        const onTable = roleStatements(handler).filter((st) =>
          JSON.stringify(st.Resource).includes("UserOrgMembershipTable"),
        );
        const actions = onTable.flatMap(actionsOf);
        expect(actions).toContain("dynamodb:GetItem");
        expect(
          actions.filter((a) =>
            /^dynamodb:(Put|Update|Delete|BatchWrite)/.test(a),
          ),
        ).toEqual([]);
      },
    );
  });
});
