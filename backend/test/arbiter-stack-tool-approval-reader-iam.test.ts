/**
 * CIT-869 — IAM of the tool-approval reader.
 *
 * Each approval is a grant row of its own, so the worker finds the grants of a
 * tuple with a Query on the ledger's `workflow-index` GSI (it used to GetItem
 * one row). The Query grant must stay as narrow as the other ledger grants:
 *   * Query only, on the `workflow-index` ARN: not the table ARN, not `index/*`;
 *   * only the partitions the grant writer uses (`TOOL_APPROVAL#...`), through
 *     dynamodb:LeadingKeys, so the grant cannot read other ledger rows;
 *   * the worker wrapper's own PutItem and GetItem grants are unchanged. (The
 *     grant writer's role is not in this synth: it is PutItem-only and unchanged.)
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: unknown;
};

describe("ArbiterStack — tool-approval reader IAM (CIT-869)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    });
    const agentConfigTable = new dynamodb.Table(
      backendStack,
      "AgentConfigTable",
      {
        tableName: "citadel-agents-test",
        partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      },
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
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
    const arbiterStack = new ArbiterStack(app, "TestArbiterStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      executionSpecificationsTable,
    });
    template = Template.fromStack(arbiterStack);
  });

  function actionsOf(s: Statement): string[] {
    return Array.isArray(s.Action) ? s.Action : [s.Action];
  }

  /** Every Allow statement that names `action`, with the policy it sits in. */
  function statementsWith(
    action: string,
  ): { policy: string; statement: Statement }[] {
    const out: { policy: string; statement: Statement }[] = [];
    const policies = template.findResources("AWS::IAM::Policy");
    for (const [logicalId, res] of Object.entries(policies)) {
      const statements = (
        res as { Properties: { PolicyDocument: { Statement: Statement[] } } }
      ).Properties.PolicyDocument.Statement;
      for (const statement of statements) {
        if (
          statement.Effect === "Allow" &&
          actionsOf(statement).includes(action)
        ) {
          out.push({ policy: logicalId, statement });
        }
      }
    }
    return out;
  }

  const isLedgerQuery = (s: Statement): boolean => {
    const text = JSON.stringify(s.Resource);
    return text.includes("GovernanceLedgerTable");
  };

  test("the worker wrapper may Query the workflow-index of the ledger", () => {
    const grants = statementsWith("dynamodb:Query").filter((g) =>
      isLedgerQuery(g.statement),
    );
    const workers = grants.filter((g) =>
      g.policy.startsWith("WorkerAgentWrapper"),
    );
    expect(workers).toHaveLength(1);
    expect(JSON.stringify(workers[0].statement.Resource)).toContain(
      "/index/workflow-index",
    );
  });

  test("the Query grant names the one index, not the table and not index/*", () => {
    const grants = statementsWith("dynamodb:Query").filter(
      (g) =>
        g.policy.startsWith("WorkerAgentWrapper") && isLedgerQuery(g.statement),
    );
    expect(grants.length).toBeGreaterThan(0);
    for (const { statement } of grants) {
      const text = JSON.stringify(statement.Resource);
      expect(text).toContain("/index/workflow-index");
      expect(text).not.toContain("index/*");
      expect(text).not.toContain('"*"');
      expect(actionsOf(statement)).toEqual(["dynamodb:Query"]);
    }
  });

  test("the Query grant is limited to the TOOL_APPROVAL# partitions", () => {
    const worker = statementsWith("dynamodb:Query").find(
      (g) =>
        g.policy.startsWith("WorkerAgentWrapper") && isLedgerQuery(g.statement),
    );
    expect(worker).toBeDefined();
    expect(worker!.statement.Condition).toEqual({
      "ForAllValues:StringLike": {
        "dynamodb:LeadingKeys": ["TOOL_APPROVAL#*"],
      },
    });
  });

  test("the worker wrapper has no Scan, and no Query on the table ARN itself", () => {
    for (const action of ["dynamodb:Scan", "dynamodb:Query"]) {
      for (const { policy, statement } of statementsWith(action)) {
        if (!policy.startsWith("WorkerAgentWrapper")) continue;
        const resources = JSON.stringify(statement.Resource);
        if (!resources.includes("GovernanceLedgerTable")) continue;
        expect(action).toBe("dynamodb:Query");
        expect(resources).toContain("/index/workflow-index");
      }
    }
  });

  test("the worker wrapper keeps its PutItem and GetItem grants on the ledger", () => {
    for (const action of ["dynamodb:PutItem", "dynamodb:GetItem"]) {
      const grants = statementsWith(action).filter(
        (g) =>
          g.policy.startsWith("WorkerAgentWrapper") &&
          isLedgerQuery(g.statement),
      );
      expect(grants).toHaveLength(1);
      expect(actionsOf(grants[0].statement)).toEqual([action]);
    }
  });
});
