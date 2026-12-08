import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";
import {
  CfnPolicyResourceLike,
  CfnStatementLike,
} from "./helpers/registry-ssm";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

/**
 * cloudwatch:PutMetricData has no resource-level scoping, so Resource is "*".
 * The only narrowing available is the `cloudwatch:namespace` condition key.
 * Several Lambda roles used to carry an unconditioned grant (the stack
 * comments claimed the namespace was "narrowed in code", which IAM does not
 * enforce), so a compromised function could publish into any namespace,
 * including AWS/* and other tenants' alarm namespaces.
 *
 * Each expected list below is the set of namespaces the function's code (and
 * the layer modules it imports) passes to put_metric_data / PutMetricDataCommand:
 *
 *   WorkerAgentWrapper
 *     Citadel/Workflows  workerWrapper/index.py (METRIC_NAMESPACE from
 *                        common/metrics_constants.py)
 *     CitadelGovernance  workerWrapper/tools/escalate.py
 *     Citadel/Arbiter    common/tenant_guard.py (require_same_org, imported
 *                        by workerWrapper/index.py and tool_run_handler.py)
 *   FabricatorAgent
 *     Citadel/Fabricator fabricator/index.py, fabricator/tools_config.py
 *     CitadelArbiter     fabricator/index.py (STALE_PENDING_METRIC_NAMESPACE)
 *     Citadel/Arbiter    common/tenant_guard.py (filter_by_org, imported by
 *                        fabricator/tools_config.py)
 *     Citadel/Workflows  governance/hierarchy.py (GovernanceModeUnresolved,
 *                        read by the design-assessment gate)
 *   StepRunnerFunction
 *     Citadel/Workflows  stepRunner/executor.py (common/metrics_constants.py)
 *   WorkflowTimeoutWatchdogFunction
 *     Citadel/Workflows  stepRunner/timeout_watchdog.py, executor.py
 *     Citadel/StepRunner stepRunner/timeout_watchdog.py
 *   OrchestrationWatchdogFunction (arbiter/supervisorWatchdog)
 *     Citadel/Arbiter    supervisorWatchdog/index.py (StalledOrchestrations)
 *   LedgerExportFunction (arbiter/ledgerExport)
 *     Citadel/Arbiter    ledgerExport/index.py (LedgerExportLagSeconds, LedgerExportFailures)
 *   GovernanceGraphSnapshotFn / GovernanceGraphSnapshotOnChangeFn
 *     Citadel/Governance/GraphSnapshot (src/lambda/governance-graph-snapshot*.ts)
 *   GovernanceModeRefresherFn
 *     Citadel/Governance/Refresher (src/lambda/governance-mode-refresher.ts)
 *   GovernanceFindingFanoutFn
 *     Citadel/Governance/Fanout (src/lambda/governance-finding-fanout.ts)
 */
const EXPECTED_NAMESPACES: Array<{ prefix: string; namespaces: string[] }> = [
  {
    prefix: "WorkerAgentWrapper",
    namespaces: ["Citadel/Arbiter", "Citadel/Workflows", "CitadelGovernance"],
  },
  {
    prefix: "FabricatorAgent",
    namespaces: [
      "Citadel/Arbiter",
      "Citadel/Fabricator",
      "Citadel/Workflows",
      "CitadelArbiter",
    ],
  },
  { prefix: "StepRunnerFunction", namespaces: ["Citadel/Workflows"] },
  {
    prefix: "WorkflowTimeoutWatchdogFunction",
    namespaces: ["Citadel/StepRunner", "Citadel/Workflows"],
  },
  { prefix: "OrchestrationWatchdogFunction", namespaces: ["Citadel/Arbiter"] },
  { prefix: "LedgerExportFunction", namespaces: ["Citadel/Arbiter"] },
  {
    prefix: "GovernanceGraphSnapshotFn",
    namespaces: ["Citadel/Governance/GraphSnapshot"],
  },
  {
    prefix: "GovernanceGraphSnapshotOnChangeFn",
    namespaces: ["Citadel/Governance/GraphSnapshot"],
  },
  {
    prefix: "GovernanceModeRefresherFn",
    namespaces: ["Citadel/Governance/Refresher"],
  },
  {
    prefix: "GovernanceFindingFanoutFn",
    namespaces: ["Citadel/Governance/Fanout"],
  },
];

function createFixture(app: cdk.App) {
  const backendStack = new cdk.Stack(app, "MockBackendStack", {
    env: { account: "123456789012", region: "us-east-1" },
  });

  const table = (id: string, name: string, key: string) =>
    new dynamodb.Table(backendStack, id, {
      tableName: name,
      partitionKey: { name: key, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });

  return {
    agentEventBus: new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    }),
    agentConfigTable: table(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    ),
    codeBucket: new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
    }),
    workflowsTable: table(
      "WorkflowsTable",
      "citadel-workflows-test",
      "workflowId",
    ),
    executionsTable: table(
      "ExecutionsTable",
      "citadel-executions-test",
      "executionId",
    ),
    fanoutFunction: new lambda.Function(backendStack, "FanoutFunction", {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: "workflow-progress-fanout.handler",
      code: lambda.Code.fromAsset("dist/lambda"),
      timeout: cdk.Duration.seconds(30),
    }),
    appSyncEndpoint: appSyncApi.graphqlUrl,
    appSyncApi,
    appsTable: table("AppsTable", "citadel-apps-test", "appId"),
    executionSpecificationsTable: table(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    ),
  };
}

type PolicyStatement = CfnStatementLike & {
  Condition?: { StringEquals?: Record<string, string | string[]> };
};

function actionsOf(statement: CfnStatementLike): string[] {
  return ([] as string[]).concat(statement.Action ?? []);
}

describe("ArbiterStack — PutMetricData is scoped to the namespaces each function emits", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const stack = new ArbiterStack(app, "TestArbiterStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      ...createFixture(app),
    });
    template = Template.fromStack(stack);
  });

  function roleLogicalId(prefix: string): string {
    const fns = template.findResources("AWS::Lambda::Function");
    const matches = Object.entries(fns).filter(([id]) => id.startsWith(prefix));
    expect(matches.map(([id]) => id)).toHaveLength(1);
    const role = (
      matches[0][1].Properties as { Role?: { "Fn::GetAtt"?: string[] } }
    ).Role?.["Fn::GetAtt"]?.[0];
    expect(role).toBeDefined();
    return role as string;
  }

  function putMetricDataStatements(prefix: string): PolicyStatement[] {
    const roleId = roleLogicalId(prefix);
    const policies = template.findResources(
      "AWS::IAM::Policy",
    ) as unknown as Record<string, CfnPolicyResourceLike>;
    const out: PolicyStatement[] = [];
    for (const policy of Object.values(policies)) {
      if (!policy.Properties?.Roles?.some((r) => r.Ref === roleId)) continue;
      for (const statement of policy.Properties?.PolicyDocument?.Statement ??
        []) {
        if (actionsOf(statement).includes("cloudwatch:PutMetricData")) {
          out.push(statement as PolicyStatement);
        }
      }
    }
    return out;
  }

  for (const { prefix, namespaces } of EXPECTED_NAMESPACES) {
    describe(prefix, () => {
      test("has exactly one PutMetricData statement, Allow on Resource *", () => {
        const statements = putMetricDataStatements(prefix);
        expect(statements).toHaveLength(1);
        expect(statements[0].Effect).toBe("Allow");
        expect(statements[0].Resource).toBe("*");
      });

      test("the statement carries a cloudwatch:namespace StringEquals condition", () => {
        const [statement] = putMetricDataStatements(prefix);
        expect(
          statement?.Condition?.StringEquals?.["cloudwatch:namespace"],
        ).toBeDefined();
      });

      test("the condition lists exactly the namespaces the function emits", () => {
        const [statement] = putMetricDataStatements(prefix);
        const listed = ([] as string[]).concat(
          statement?.Condition?.StringEquals?.["cloudwatch:namespace"] ?? [],
        );
        expect([...listed].sort()).toEqual(namespaces);
      });
    });
  }

  test("no PutMetricData statement in the template lacks a cloudwatch:namespace condition", () => {
    const offenders: string[] = [];
    const policies = template.findResources(
      "AWS::IAM::Policy",
    ) as unknown as Record<string, CfnPolicyResourceLike>;
    for (const [logicalId, policy] of Object.entries(policies)) {
      for (const statement of policy.Properties?.PolicyDocument?.Statement ??
        []) {
        const grantsPutMetricData = actionsOf(statement).some(
          (a) =>
            a === "cloudwatch:PutMetricData" ||
            a === "cloudwatch:*" ||
            a === "*",
        );
        const effect = statement.Effect;
        const condition = (statement as PolicyStatement).Condition;
        if (
          effect === "Allow" &&
          grantsPutMetricData &&
          !condition?.StringEquals?.["cloudwatch:namespace"]
        ) {
          offenders.push(logicalId);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no managed policy or inline role policy grants PutMetricData without a namespace condition", () => {
    const documents: Array<{ id: string; statements: PolicyStatement[] }> = [];
    const managed = template.findResources("AWS::IAM::ManagedPolicy");
    for (const [id, res] of Object.entries(managed)) {
      const doc = (
        res.Properties as { PolicyDocument?: { Statement?: PolicyStatement[] } }
      ).PolicyDocument;
      documents.push({ id, statements: doc?.Statement ?? [] });
    }
    const roles = template.findResources("AWS::IAM::Role");
    for (const [id, res] of Object.entries(roles)) {
      const inline =
        (
          res.Properties as {
            Policies?: Array<{
              PolicyDocument?: { Statement?: PolicyStatement[] };
            }>;
          }
        ).Policies ?? [];
      for (const p of inline) {
        documents.push({ id, statements: p.PolicyDocument?.Statement ?? [] });
      }
    }
    const offenders = documents
      .filter(({ statements }) =>
        statements.some(
          (s) =>
            s.Effect === "Allow" &&
            actionsOf(s).some(
              (a) =>
                a === "cloudwatch:PutMetricData" ||
                a === "cloudwatch:*" ||
                a === "*",
            ) &&
            !s.Condition?.StringEquals?.["cloudwatch:namespace"],
        ),
      )
      .map(({ id }) => id);
    expect(offenders).toEqual([]);
  });
});
