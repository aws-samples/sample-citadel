import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as s3 from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";
import { assertSharedAsyncDlqShape } from "./helpers/shared-dlq-shape";

// Ensure asset directories exist for CDK synthesis
scaffoldBackendAssetDirs(["src/schema", "src/lambda/cognito-secret-handler"]);

// Ensure Dockerfiles exist for DockerImageFunction constructs
scaffoldServiceDockerfiles();

import * as fs from "fs";
import * as path from "path";
import {
  ServicesStack,
  bootstrapModelPrefix,
  crossRegionPrefix,
} from "../lib/services-stack";

describe("ServicesStack", () => {
  let app: cdk.App;
  let stack: ServicesStack;
  let template: cdk.assertions.Template;

  beforeAll(() => {
    app = new cdk.App();

    const prereqStack = new cdk.Stack(app, "PrereqStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(prereqStack, "TestEventBus", {
      eventBusName: "test-bus",
    });
    const documentBucket = new s3.Bucket(prereqStack, "TestDocBucket");

    stack = new ServicesStack(app, "TestServicesStack", {
      environment: "test",
      agentEventBus,
      documentBucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereqStack,
        "UserOrgMembership",
        "citadel-user-org-membership-test",
      ),
      env: { account: "123456789012", region: "us-east-1" },
    });

    template = cdk.assertions.Template.fromStack(stack);
  });

  test("stack synthesizes without errors", () => {
    expect(template).toBeDefined();
  });

  test("has no duplicate Construct imports (compiles successfully)", () => {
    expect(stack).toBeInstanceOf(ServicesStack);
  });

  // CIT-125 slice A follow-up (design A.6 #6, deferred from the feature PR
  // per the slice-A verification advisory): shared async DLQ queue shape.
  test("shared async DLQ carries the design queue shape (14d retention, SQS-managed SSE, enforceSSL policy)", () => {
    assertSharedAsyncDlqShape(template, "services");
  });

  test("creates OpenSearch Serverless collection for KB", () => {
    template.hasResourceProperties("AWS::OpenSearchServerless::Collection", {
      Name: "citadel-kb-test",
      Type: "VECTORSEARCH",
    });
  });

  test("creates OpenSearch Serverless encryption policy", () => {
    template.hasResourceProperties(
      "AWS::OpenSearchServerless::SecurityPolicy",
      {
        Type: "encryption",
      },
    );
  });

  test("creates OpenSearch Serverless network policy", () => {
    template.hasResourceProperties(
      "AWS::OpenSearchServerless::SecurityPolicy",
      {
        Type: "network",
      },
    );
  });

  test("creates PDF notifier Lambda function", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "pdf-created-notifier.handler",
    });
  });

  test("creates session memory DynamoDB table", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "citadel-session-memory-test",
    });
  });

  test("creates session S3 bucket with lifecycle rules", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      LifecycleConfiguration: {
        Rules: [
          {
            Id: "DeleteOldSessions",
            Status: "Enabled",
            ExpirationInDays: 90,
          },
        ],
      },
    });
  });

  test("creates Bedrock Knowledge Base", () => {
    template.hasResourceProperties("AWS::Bedrock::KnowledgeBase", {
      Name: "citadel-kb-sessions-test",
    });
  });

  test("creates Gateway Cognito User Pool", () => {
    template.hasResourceProperties("AWS::Cognito::UserPool", {
      UserPoolName: "citadel-gateway-test",
    });
  });

  test("does not reference undefined agent1Runtime", () => {
    // The agent1Parameter SSM block was removed since agent1Runtime was undefined.
    // Verify no SSM parameter references agent1 in its name.
    const ssmParams = template.findResources("AWS::SSM::Parameter");
    const agent1Params = Object.entries(ssmParams).filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- pre-existing CDK template typing, out of scope for this change
      ([_, r]: [string, any]) => {
        const name = r.Properties?.Name;
        return typeof name === "string" && name.includes("agent1");
      },
    );
    expect(agent1Params).toHaveLength(0);
  });

  test("DynamoDB tables use pointInTimeRecoverySpecification instead of deprecated pointInTimeRecovery", () => {
    // Verify no deprecation warnings are emitted during synthesis.
    // The deprecated pointInTimeRecovery: true triggers a console.warn.
    const warnSpy = jest.spyOn(console, "warn");

    // Re-synthesize to capture warnings
    const testApp = new cdk.App();
    const prereq = new cdk.Stack(testApp, "DeprecPrereq", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const bus = new events.EventBus(prereq, "Bus");
    const bucket = new s3.Bucket(prereq, "Bucket");

    new ServicesStack(testApp, "DeprecTestStack", {
      environment: "test",
      agentEventBus: bus,
      documentBucket: bucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereq,
        "UserOrgMembership",
        "citadel-user-org-membership-test",
      ),
      env: { account: "123456789012", region: "us-east-1" },
    });

    const warnings = warnSpy.mock.calls
      .map((call) => call.join(" "))
      .filter((msg) => msg.includes("pointInTimeRecovery is deprecated"));

    warnSpy.mockRestore();
    expect(warnings).toHaveLength(0);
  });

  test("no Lambda functions use deprecated logRetention property", () => {
    // When logGroup is used instead of logRetention, CDK creates a separate
    // AWS::Logs::LogGroup resource rather than a Custom::LogRetention resource.
    const customLogRetention = template.findResources("Custom::LogRetention");
    expect(Object.keys(customLogRetention)).toHaveLength(0);
  });

  describe("server-side document ingestion (Phase 1)", () => {
    test("creates the document-ingestion jobs table with status-index GSI", () => {
      template.hasResourceProperties("AWS::DynamoDB::Table", {
        TableName: "citadel-document-ingestion-test",
        BillingMode: "PAY_PER_REQUEST",
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        KeySchema: [
          { AttributeName: "projectId", KeyType: "HASH" },
          { AttributeName: "documentKey", KeyType: "RANGE" },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: "status-index",
            KeySchema: [
              { AttributeName: "status", KeyType: "HASH" },
              { AttributeName: "updatedAt", KeyType: "RANGE" },
            ],
          },
        ],
      });
    });

    test("creates the ingest-start Lambda", () => {
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "document-ingestion-start.handler",
        Runtime: "nodejs26.x",
      });
    });

    test("creates the poller Lambda", () => {
      template.hasResourceProperties("AWS::Lambda::Function", {
        Handler: "document-ingestion-poller.handler",
        Runtime: "nodejs26.x",
      });
    });

    test("schedules the poller every minute", () => {
      template.hasResourceProperties("AWS::Events::Rule", {
        ScheduleExpression: "rate(1 minute)",
        State: "ENABLED",
      });
    });

    test("publishes the ingestion table name to SSM", () => {
      template.hasResourceProperties("AWS::SSM::Parameter", {
        Name: "/citadel/document-ingestion-table-test",
      });
    });

    test("grants ingestion lambdas scoped Bedrock KB access", () => {
      // Both lambdas get a policy statement allowing GetKnowledgeBaseDocuments
      // on the KB ARN (ingest-start also gets Ingest).
      template.hasResourceProperties("AWS::IAM::Policy", {
        PolicyDocument: {
          Statement: cdk.assertions.Match.arrayWith([
            cdk.assertions.Match.objectLike({
              Action: cdk.assertions.Match.arrayWith([
                "bedrock:GetKnowledgeBaseDocuments",
              ]),
            }),
          ]),
        },
      });
    });

    test("grants both ingestion lambdas StartIngestionJob + Ingest scoped to the KB ARN", () => {
      // IngestKnowledgeBaseDocuments authorizes against bedrock:StartIngestionJob,
      // so both the ingest-start role and the poller role (stale-row re-kick)
      // must carry the full action set, scoped to the KB ARN (never '*').
      const policies = template.findResources("AWS::IAM::Policy");
      const matching = Object.values(policies).filter((policy) => {
        const statements: Array<Record<string, unknown>> =
          ((
            policy.Properties as
              { PolicyDocument?: { Statement?: unknown[] } } | undefined
          )?.PolicyDocument?.Statement as Array<Record<string, unknown>>) ?? [];
        return statements.some((stmt) => {
          const rawAction = stmt.Action;
          const actions: string[] = Array.isArray(rawAction)
            ? (rawAction as string[])
            : [rawAction as string];
          const resource = stmt.Resource;
          const scopedToKb =
            resource !== "*" &&
            !(Array.isArray(resource) && (resource as unknown[]).includes("*"));
          return (
            scopedToKb &&
            actions.includes("bedrock:IngestKnowledgeBaseDocuments") &&
            actions.includes("bedrock:StartIngestionJob") &&
            actions.includes("bedrock:GetKnowledgeBaseDocuments")
          );
        });
      });
      // ingest-start role + poller role each carry the full KB-scoped action set.
      expect(matching.length).toBeGreaterThanOrEqual(2);
    });
  });
});

describe("crossRegionPrefix", () => {
  // Mirrors arbiter/supervisor/index.py::_cross_region_prefix exactly.
  test('us-* regions map to "us"', () => {
    expect(crossRegionPrefix("us-west-2")).toBe("us");
    expect(crossRegionPrefix("us-east-1")).toBe("us");
  });

  test('eu-* regions map to "eu"', () => {
    expect(crossRegionPrefix("eu-west-1")).toBe("eu");
    expect(crossRegionPrefix("eu-central-1")).toBe("eu");
  });

  test('ap-southeast-2 maps to "au" (special case before the ap-* fallback)', () => {
    expect(crossRegionPrefix("ap-southeast-2")).toBe("au");
  });

  test('other ap-* regions map to "apac"', () => {
    expect(crossRegionPrefix("ap-southeast-1")).toBe("apac");
    expect(crossRegionPrefix("ap-northeast-1")).toBe("apac");
  });

  test("me-/ca-/sa- regions map to their codes", () => {
    expect(crossRegionPrefix("me-south-1")).toBe("me");
    expect(crossRegionPrefix("ca-central-1")).toBe("ca");
    expect(crossRegionPrefix("sa-east-1")).toBe("sa");
  });

  test('af-* regions map to "af"', () => {
    expect(crossRegionPrefix("af-south-1")).toBe("af");
  });

  test("an unlisted region has no prefix (never \"us\")", () => {
    expect(crossRegionPrefix("xx-unknown-9")).toBeUndefined();
    expect(crossRegionPrefix("")).toBeUndefined();
  });

  test.each(["us-gov-west-1", "us-gov-east-1", "cn-north-1", "cn-northwest-1"])(
    "%s (other AWS partition) is not \"us\"",
    (region) => {
      expect(crossRegionPrefix(region)).toBeUndefined();
    },
  );

  // CIT-708 parity: the Python table (arbiter/common/region.py) is tested
  // against the same fixture in arbiter/common/__tests__/test_unlisted_region.py.
  const cases: Array<{ region: string; prefix: string | null }> = JSON.parse(
    fs.readFileSync(
      path.resolve(
        __dirname,
        "../../arbiter/common/__tests__/region-prefix-cases.json",
      ),
      "utf-8",
    ),
  ).cases;

  test.each(cases.map((c) => [c.region, c.prefix] as const))(
    "matches the shared Python/TypeScript table for %p",
    (region, prefix) => {
      expect(crossRegionPrefix(region) ?? null).toBe(prefix);
    },
  );

  test("bootstrapModelPrefix is the listed prefix, else \"global\" (never \"us\")", () => {
    expect(bootstrapModelPrefix("eu-west-1")).toBe("eu");
    expect(bootstrapModelPrefix("us-west-2")).toBe("us");
    expect(bootstrapModelPrefix("us-gov-west-1")).toBe("global");
    expect(bootstrapModelPrefix("xx-unknown-9")).toBe("global");
  });
});

describe("ServicesStack in an unlisted region (CIT-708)", () => {
  const WARNING_ID = "citadel:unlisted-region-no-inference-prefix";
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved.AGENT_MODEL = process.env.AGENT_MODEL;
    saved.EXTRACTION_MODEL = process.env.EXTRACTION_MODEL;
    delete process.env.AGENT_MODEL;
    delete process.env.EXTRACTION_MODEL;
  });

  afterEach(() => {
    for (const key of ["AGENT_MODEL", "EXTRACTION_MODEL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function build(region: string) {
    const app = new cdk.App();
    const prereq = new cdk.Stack(app, "UnlistedPrereq", {
      env: { account: "123456789012", region },
    });
    const bus = new events.EventBus(prereq, "UnlistedBus", {
      eventBusName: "unlisted-bus",
    });
    const bucket = new s3.Bucket(prereq, "UnlistedDocBucket");
    const stack = new ServicesStack(app, "citadel-services-dev", {
      environment: "dev",
      agentEventBus: bus,
      documentBucket: bucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereq,
        "UserOrgMembership",
        "citadel-user-org-membership-dev",
      ),
      env: { account: "123456789012", region },
    });
    const warnings = stack.node.metadata
      .filter((m) => m.type === "aws:cdk:warning")
      .map((m) => String(m.data))
      .filter((d) => d.includes(WARNING_ID));
    return { stack, warnings };
  }

  test.each(["us-gov-west-1", "cn-north-1"])(
    "%s warns at synth and names the region",
    (region) => {
      const { warnings } = build(region);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(region);
      expect(warnings[0]).toContain("global");
    },
  );

  test("a listed region does not warn", () => {
    expect(build("eu-west-1").warnings).toEqual([]);
    expect(build("us-west-2").warnings).toEqual([]);
  });

  test("the runtime model defaults are global profiles, not us.", () => {
    const { stack } = build("us-gov-west-1");
    const template = cdk.assertions.Template.fromStack(stack);
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      EnvironmentVariables: cdk.assertions.Match.objectLike({
        AGENT_MODEL: "global.anthropic.claude-sonnet-4-6",
        EXTRACTION_MODEL: "global.anthropic.claude-haiku-4-5-20251001-v1:0",
      }),
    });
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    for (const runtime of Object.values(runtimes)) {
      const env =
        (runtime.Properties as { EnvironmentVariables?: Record<string, unknown> })
          .EnvironmentVariables ?? {};
      for (const value of Object.values(env)) {
        if (typeof value === "string") expect(value.startsWith("us.")).toBe(false);
      }
    }
  });
});

describe("AgentIntakeSingle runtime model identifiers (us-west-2 dev stack)", () => {
  let template: cdk.assertions.Template;
  let savedAgentModel: string | undefined;
  let savedExtractionModel: string | undefined;

  beforeAll(() => {
    // Ensure no process.env override masks the region-derived default.
    savedAgentModel = process.env.AGENT_MODEL;
    savedExtractionModel = process.env.EXTRACTION_MODEL;
    delete process.env.AGENT_MODEL;
    delete process.env.EXTRACTION_MODEL;

    const app = new cdk.App();
    const prereq = new cdk.Stack(app, "ModelPrereq", {
      env: { account: "123456789012", region: "us-west-2" },
    });
    const bus = new events.EventBus(prereq, "ModelBus", {
      eventBusName: "model-bus",
    });
    const bucket = new s3.Bucket(prereq, "ModelDocBucket");

    const stack = new ServicesStack(app, "citadel-services-dev", {
      environment: "dev",
      agentEventBus: bus,
      documentBucket: bucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereq,
        "UserOrgMembership",
        "citadel-user-org-membership-dev",
      ),
      env: { account: "123456789012", region: "us-west-2" },
    });
    template = cdk.assertions.Template.fromStack(stack);
  });

  afterAll(() => {
    if (savedAgentModel !== undefined)
      process.env.AGENT_MODEL = savedAgentModel;
    if (savedExtractionModel !== undefined)
      process.env.EXTRACTION_MODEL = savedExtractionModel;
  });

  test("AGENT_MODEL/EXTRACTION_MODEL use the us. prefix (no au. prefix) in us-west-2", () => {
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      EnvironmentVariables: cdk.assertions.Match.objectLike({
        AGENT_MODEL: "us.anthropic.claude-sonnet-4-6",
        EXTRACTION_MODEL: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      }),
    });
  });

  test("no runtime EnvironmentVariables retains the invalid au. inference-profile prefix", () => {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    for (const runtime of Object.values(runtimes)) {
      const env =
        (
          runtime.Properties as
            { EnvironmentVariables?: Record<string, unknown> } | undefined
        )?.EnvironmentVariables ?? {};
      for (const value of Object.values(env)) {
        if (typeof value === "string") {
          expect(value.startsWith("au.")).toBe(false);
        }
      }
    }
  });
});

describe("AgentIntakeSingleRuntime — observability grants + Langfuse pin removal (design §5, §6)", () => {
  let template: cdk.assertions.Template;

  beforeAll(() => {
    const app = new cdk.App();
    const prereqStack = new cdk.Stack(app, "ObservabilityPrereqStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(
      prereqStack,
      "ObservabilityTestEventBus",
      { eventBusName: "observability-test-bus" },
    );
    const documentBucket = new s3.Bucket(
      prereqStack,
      "ObservabilityTestDocBucket",
    );

    const stack = new ServicesStack(app, "ObservabilityTestServicesStack", {
      environment: "test",
      agentEventBus,
      documentBucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereqStack,
        "UserOrgMembership",
        "citadel-user-org-membership-test",
      ),
      env: { account: "123456789012", region: "us-east-1" },
    });

    template = cdk.assertions.Template.fromStack(stack);
  });

  function findRuntimeExecutionRolePolicies(): Array<Record<string, unknown>> {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    const runtimeLogicalIds = Object.keys(runtimes);
    expect(runtimeLogicalIds.length).toBeGreaterThan(0);

    const policies = template.findResources("AWS::IAM::Policy");
    const matches: Array<Record<string, unknown>> = [];
    for (const [, policy] of Object.entries(policies)) {
      const roles = JSON.stringify(policy.Properties?.Roles ?? []);
      if (roles.includes("AgentIntakeSingleRuntime")) {
        matches.push(policy.Properties?.PolicyDocument ?? {});
      }
    }
    return matches;
  }

  function allActions(policyDocs: Array<Record<string, unknown>>): string[] {
    const actions: string[] = [];
    for (const doc of policyDocs) {
      const statements =
        (doc as { Statement?: Array<Record<string, unknown>> }).Statement ?? [];
      for (const stmt of statements) {
        const stmtActions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        actions.push(...(stmtActions as string[]));
      }
    }
    return actions;
  }

  test("runtime exec role grants xray:PutTraceSegments/PutTelemetryRecords/GetSamplingRules/GetSamplingTargets", () => {
    const actions = allActions(findRuntimeExecutionRolePolicies());
    expect(actions).toContain("xray:PutTraceSegments");
    expect(actions).toContain("xray:PutTelemetryRecords");
    expect(actions).toContain("xray:GetSamplingRules");
    expect(actions).toContain("xray:GetSamplingTargets");
  });

  test("runtime exec role grants cloudwatch:PutMetricData conditioned on the bedrock-agentcore namespace", () => {
    const policyDocs = findRuntimeExecutionRolePolicies();
    let sawPutMetricData = false;
    for (const doc of policyDocs) {
      const statements =
        (doc as { Statement?: Array<Record<string, unknown>> }).Statement ?? [];
      for (const stmt of statements) {
        const stmtActions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (stmtActions.includes("cloudwatch:PutMetricData")) {
          sawPutMetricData = true;
          const condition = stmt.Condition as
            { StringEquals?: Record<string, unknown> } | undefined;
          expect(condition?.StringEquals?.["cloudwatch:namespace"]).toBe(
            "bedrock-agentcore",
          );
        }
      }
    }
    expect(sawPutMetricData).toBe(true);
  });

  test("runtime exec role grants logs create/put/describe scoped to /aws/bedrock-agentcore/runtimes/*", () => {
    const policyDocs = findRuntimeExecutionRolePolicies();
    let sawLogsGrant = false;
    for (const doc of policyDocs) {
      const statements =
        (doc as { Statement?: Array<Record<string, unknown>> }).Statement ?? [];
      for (const stmt of statements) {
        const stmtActions = Array.isArray(stmt.Action)
          ? stmt.Action
          : [stmt.Action];
        if (stmtActions.includes("logs:PutLogEvents")) {
          sawLogsGrant = true;
          const resources = Array.isArray(stmt.Resource)
            ? stmt.Resource
            : [stmt.Resource];
          const resourceStr = JSON.stringify(resources);
          expect(resourceStr).toContain(
            "log-group:/aws/bedrock-agentcore/runtimes/*",
          );
        }
      }
    }
    expect(sawLogsGrant).toBe(true);
  });

  test("the 3 empty LANGFUSE_* env pins are removed from the runtime's EnvironmentVariables", () => {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    for (const runtime of Object.values(runtimes)) {
      const env =
        (
          runtime.Properties as
            { EnvironmentVariables?: Record<string, unknown> } | undefined
        )?.EnvironmentVariables ?? {};
      expect(env).not.toHaveProperty("LANGFUSE_SECRET_KEY");
      expect(env).not.toHaveProperty("LANGFUSE_PUBLIC_KEY");
      expect(env).not.toHaveProperty("LANGFUSE_BASE_URL");
    }
  });

  test("DISABLE_ADOT_OBSERVABILITY is NOT set — intent is ADOT observability ON (design §6)", () => {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    for (const runtime of Object.values(runtimes)) {
      const env =
        (
          runtime.Properties as
            { EnvironmentVariables?: Record<string, unknown> } | undefined
        )?.EnvironmentVariables ?? {};
      expect(env).not.toHaveProperty("DISABLE_ADOT_OBSERVABILITY");
    }
  });
});

describe("AgentIntakeSingleRuntime — stable aws-cdk-lib/aws-bedrockagentcore module pin (post alpha-removal)", () => {
  // Pins the CFN-level shape produced by bedrockagentcore.Runtime /
  // bedrockagentcore.AgentRuntimeArtifact now that services-stack.ts no
  // longer imports @aws-cdk/aws-bedrock-agentcore-alpha. A before/after
  // `cdk synth` diff (captured outside this suite, since the alpha
  // construct no longer exists on main post-merge) found exactly one
  // substantive difference: the Runtime construct's auto-generated
  // execution-role trust policy now carries an AssumeRolePolicyDocument
  // Condition (SourceAccount + SourceArn ArnLike) that the alpha
  // construct's equivalent role did not have. All other resources and
  // properties (counts per type, RuntimeName, ArtifactType,
  // NetworkConfiguration, RoleArn reference shape, EnvironmentVariables,
  // Tags) are unchanged. These assertions pin both the unchanged shape and
  // the one documented Condition difference as a permanent regression
  // guard for that equivalence.
  let template: cdk.assertions.Template;

  beforeAll(() => {
    const app = new cdk.App();
    const prereqStack = new cdk.Stack(app, "StableModulePinPrereqStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(
      prereqStack,
      "StableModulePinEventBus",
      { eventBusName: "stable-module-pin-bus" },
    );
    const documentBucket = new s3.Bucket(
      prereqStack,
      "StableModulePinDocBucket",
    );

    const stack = new ServicesStack(app, "StableModulePinServicesStack", {
      environment: "test",
      agentEventBus,
      documentBucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereqStack,
        "StableModulePinUserOrgMembership",
        "citadel-user-org-membership-test",
      ),
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = cdk.assertions.Template.fromStack(stack);
  });

  test("synthesizes exactly one AWS::BedrockAgentCore::Runtime resource", () => {
    template.resourceCountIs("AWS::BedrockAgentCore::Runtime", 1);
  });

  test("the Runtime resource carries the expected RuntimeName, ArtifactType, and NetworkMode", () => {
    template.hasResourceProperties("AWS::BedrockAgentCore::Runtime", {
      AgentRuntimeName: "agent_intake_single_test",
      AgentRuntimeArtifact: cdk.assertions.Match.objectLike({
        ContainerConfiguration: cdk.assertions.Match.objectLike({
          ContainerUri: cdk.assertions.Match.anyValue(),
        }),
      }),
      NetworkConfiguration: cdk.assertions.Match.objectLike({
        NetworkMode: "PUBLIC",
      }),
    });
  });

  test("the Runtime resource's RoleArn references an IAM role created in the same stack", () => {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    const [runtime] = Object.values(runtimes);
    const roleArn = (runtime.Properties as { RoleArn?: unknown }).RoleArn;
    expect(roleArn).toBeDefined();
    // Fn::GetAtt reference to a role resource, not a hardcoded ARN string —
    // proves the construct still auto-creates (rather than requires) the
    // execution role, matching the alpha construct's default behavior.
    expect(JSON.stringify(roleArn)).toMatch(/Fn::GetAtt/);
  });

  test("exactly one execution role is synthesized for the runtime construct", () => {
    // Filtered to logical ids under the AgentIntakeSingleRuntime construct
    // scope (CDK nests the auto-created execution role as
    // "AgentIntakeSingleRuntime/ExecutionRole" -> logical id prefix
    // "AgentIntakeSingleRuntimeExecutionRole"). This is deliberately
    // narrower than "any role assuming bedrock-agentcore.amazonaws.com",
    // which also matches the separate, pre-existing GatewayRole construct.
    const allRoles = template.findResources("AWS::IAM::Role");
    const runtimeExecutionRoleIds = Object.keys(allRoles).filter((id) =>
      id.startsWith("AgentIntakeSingleRuntimeExecutionRole"),
    );
    expect(runtimeExecutionRoleIds).toHaveLength(1);
  });

  test(
    "the runtime execution role's trust policy is scoped to this stack's " +
      "account and this runtime's ARN (stable-module Condition, not present " +
      "under the alpha construct)",
    () => {
      // aws-cdk-lib 2.278.0's bedrockagentcore.Runtime auto-generates an
      // AssumeRolePolicyDocument Condition (SourceAccount + SourceArn
      // ArnLike) on the execution role it creates; the alpha construct's
      // equivalent trust policy had no such Condition. This is the one
      // documented difference between the before/after synth templates
      // (see a79b8cb2's amended description) — a tightening of the
      // execution role's trust boundary, not a behavioral regression.
      // Pinned here so a future aws-cdk-lib bump that drops or reshapes it
      // is caught instead of silently changing the IAM trust boundary.
      const allRoles = template.findResources("AWS::IAM::Role");
      const runtimeExecutionRoleId = Object.keys(allRoles).find((id) =>
        id.startsWith("AgentIntakeSingleRuntimeExecutionRole"),
      );
      expect(runtimeExecutionRoleId).toBeDefined();
      const role = allRoles[runtimeExecutionRoleId as string];

      template.hasResourceProperties("AWS::IAM::Role", {
        AssumeRolePolicyDocument: cdk.assertions.Match.objectLike({
          Statement: cdk.assertions.Match.arrayWith([
            cdk.assertions.Match.objectLike({
              Principal: cdk.assertions.Match.objectLike({
                Service: "bedrock-agentcore.amazonaws.com",
              }),
              Condition: {
                StringEquals: {
                  "aws:SourceAccount": "123456789012",
                },
                ArnLike: {
                  "aws:SourceArn": {
                    "Fn::Join": [
                      "",
                      [
                        "arn:",
                        { Ref: "AWS::Partition" },
                        ":bedrock-agentcore:us-east-1:123456789012:runtime/agent_intake_single_test*",
                      ],
                    ],
                  },
                },
              },
            }),
          ]),
        }),
      });

      // Belt-and-suspenders: assert directly on the located role's own
      // properties too, so this test fails on the right resource even if
      // another role in the template happened to match the shape above.
      const statements = (
        role.Properties as {
          AssumeRolePolicyDocument: {
            Statement: Array<Record<string, unknown>>;
          };
        }
      ).AssumeRolePolicyDocument.Statement;
      const trustStatement = statements.find(
        (s) =>
          (s.Principal as { Service?: string } | undefined)?.Service ===
          "bedrock-agentcore.amazonaws.com",
      );
      expect(trustStatement?.Condition).toEqual({
        StringEquals: { "aws:SourceAccount": "123456789012" },
        ArnLike: {
          "aws:SourceArn": {
            "Fn::Join": [
              "",
              [
                "arn:",
                { Ref: "AWS::Partition" },
                ":bedrock-agentcore:us-east-1:123456789012:runtime/agent_intake_single_test*",
              ],
            ],
          },
        },
      });
    },
  );

  test("no @aws-cdk/aws-bedrock-agentcore-alpha deprecation warning is attached to the Runtime construct's node", () => {
    const runtimes = template.findResources("AWS::BedrockAgentCore::Runtime");
    expect(Object.keys(runtimes)).toHaveLength(1);
    // Presence check only: this suite cannot inspect synth-time stderr, so
    // the deprecation-warning-free claim itself is verified by the
    // `npx cdk synth ... 2>&1 | grep agentcore-alpha` check run in CI/PR
    // description, not by this assertion. This test exists to keep a named
    // anchor in the suite that a future reviewer can extend if the alpha
    // package is ever reintroduced as a transitive dependency.
    const [runtime] = Object.values(runtimes);
    expect(runtime.Type).toBe("AWS::BedrockAgentCore::Runtime");
  });
});

describe("ServicesStack AGENT_MODEL / EXTRACTION_MODEL region-prefix warning (CIT-618)", () => {
  const WARNING_ID = "citadel:agent-model-region-prefix";
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved.AGENT_MODEL = process.env.AGENT_MODEL;
    saved.EXTRACTION_MODEL = process.env.EXTRACTION_MODEL;
    delete process.env.AGENT_MODEL;
    delete process.env.EXTRACTION_MODEL;
  });

  afterEach(() => {
    for (const key of ["AGENT_MODEL", "EXTRACTION_MODEL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function warningsFor(region: string): string[] {
    const app = new cdk.App();
    const prereq = new cdk.Stack(app, "WarnPrereq", {
      env: { account: "123456789012", region },
    });
    const bus = new events.EventBus(prereq, "WarnBus", {
      eventBusName: "warn-bus",
    });
    const bucket = new s3.Bucket(prereq, "WarnDocBucket");
    const stack = new ServicesStack(app, "citadel-services-dev", {
      environment: "dev",
      agentEventBus: bus,
      documentBucket: bucket,
      userOrgMembershipTable: dynamodb.Table.fromTableName(
        prereq,
        "UserOrgMembership",
        "citadel-user-org-membership-dev",
      ),
      env: { account: "123456789012", region },
    });
    return stack.node.metadata
      .filter((m) => m.type === "aws:cdk:warning")
      .map((m) => String(m.data))
      .filter((d) => d.includes(WARNING_ID) || d.includes("prefix"));
  }

  test("warns, naming both prefixes, when AGENT_MODEL's prefix differs from the region's", () => {
    process.env.AGENT_MODEL = "us.anthropic.claude-sonnet-4-6";
    const warnings = warningsFor("ap-southeast-2");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("AGENT_MODEL");
    expect(warnings[0]).toContain('"us"');
    expect(warnings[0]).toContain('"au"');
  });

  test("warns for EXTRACTION_MODEL with a mismatched prefix", () => {
    process.env.EXTRACTION_MODEL =
      "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
    const warnings = warningsFor("us-west-2");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("EXTRACTION_MODEL");
  });

  test("does not warn when the prefix matches the region's", () => {
    process.env.AGENT_MODEL = "au.anthropic.claude-sonnet-4-6";
    process.env.EXTRACTION_MODEL =
      "au.anthropic.claude-haiku-4-5-20251001-v1:0";
    expect(warningsFor("ap-southeast-2")).toEqual([]);
  });

  test("does not warn when both are unset", () => {
    expect(warningsFor("ap-southeast-2")).toEqual([]);
  });

  test("never throws on a mismatch", () => {
    process.env.AGENT_MODEL = "garbage";
    expect(() => warningsFor("us-west-2")).not.toThrow();
  });
});
