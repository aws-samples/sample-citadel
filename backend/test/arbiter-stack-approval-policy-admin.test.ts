import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

interface Stmt {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
}
interface PolicyRes {
  Properties: {
    Roles: Array<{ Ref?: string }>;
    PolicyDocument: { Statement: Stmt[] };
  };
}
interface FnRes {
  Properties: {
    Handler?: string;
    Role?: { "Fn::GetAtt": [string, string] };
    Environment?: { Variables?: Record<string, unknown> };
  };
}
interface DataSourceRes {
  Properties: {
    Name: string;
    Type: string;
    LambdaConfig: { LambdaFunctionArn: { "Fn::GetAtt": [string, string] } };
  };
}
interface ResolverRes {
  Properties: {
    TypeName: string;
    FieldName: string;
    DataSourceName?: { "Fn::GetAtt"?: [string, string] };
  };
}

// CIT-031 commit 3: the approval policy admin API. A dedicated resolver Lambda
// is the only writer of the policies table; the worker keeps its read-only
// grant, and the governance UI resolver gets nothing.
describe("ArbiterStack — approval policy admin API (CIT-031)", () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
    const backendStack = new cdk.Stack(app, "MockBackendStack", {
      env: { account: "123456789012", region: "us-east-1" },
    });
    const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
      eventBusName: "citadel-agents-test",
    });
    const mkTable = (id: string, name: string, pk: string) =>
      new dynamodb.Table(backendStack, id, {
        tableName: name,
        partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    const agentConfigTable = mkTable(
      "AgentConfigTable",
      "citadel-agents-test",
      "agentId",
    );
    const executionSpecificationsTable = mkTable(
      "ExecutionSpecificationsTable",
      "citadel-execution-specifications-test",
      "specId",
    );
    const codeBucket = new Bucket(backendStack, "CodeBucket", {
      bucketName: "citadel-code-test",
    });
    const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
      name: "mock-api",
      schema: appsync.SchemaFile.fromAsset(
        path.resolve(__dirname, "../src/schema/schema.graphql"),
      ),
    });

    const stack = new ArbiterStack(app, "TestArbiterStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
      agentEventBus,
      agentConfigTable,
      codeBucket,
      executionSpecificationsTable,
      appSyncApi,
    });
    template = Template.fromStack(stack);
  });

  const policiesTableId = () =>
    Object.keys(
      template.findResources("AWS::DynamoDB::Table", {
        Properties: { TableName: "citadel-approval-policies-test" },
      }),
    )[0];
  const ledgerTableId = () =>
    Object.keys(
      template.findResources("AWS::DynamoDB::Table", {
        Properties: { TableName: "citadel-governance-ledger-test" },
      }),
    )[0];

  const resolverFnEntry = () => {
    const fns = template.findResources("AWS::Lambda::Function", {
      Properties: { Handler: "approval-policy-resolver.handler" },
    });
    const entries = Object.entries(fns);
    expect(entries).toHaveLength(1);
    return entries[0] as [string, FnRes];
  };

  /** Statements of the IAM policies attached to the role of one function. */
  const statementsOfFunction = (fnLogicalId: string) => {
    const fn = template.toJSON().Resources[fnLogicalId];
    const roleId: string = fn.Properties.Role["Fn::GetAtt"][0];
    return Object.values(
      template.findResources("AWS::IAM::Policy") as Record<string, PolicyRes>,
    )
      .filter((p) =>
        (p.Properties.Roles as Array<{ Ref?: string }>).some(
          (r) => r.Ref === roleId,
        ),
      )
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Stmt[]);
  };
  const actionsOf = (s: Stmt): string[] =>
    Array.isArray(s.Action) ? s.Action : [s.Action];
  const mentions = (s: Stmt, logicalId: string) =>
    JSON.stringify(s.Resource ?? "").includes(logicalId);

  test("one resolver Lambda runs approval-policy-resolver", () => {
    const [, fn] = resolverFnEntry();
    expect(fn.Properties.Handler).toBe("approval-policy-resolver.handler");
  });

  test("its env carries the policies table, the ledger table and the environment", () => {
    const [, fn] = resolverFnEntry();
    expect(fn.Properties.Environment?.Variables).toMatchObject({
      ENVIRONMENT: "test",
      APPROVAL_POLICIES_TABLE: { Ref: policiesTableId() },
      GOVERNANCE_LEDGER_TABLE: { Ref: ledgerTableId() },
    });
  });

  test("it may read and write the policies table, with exactly GetItem, Query, PutItem and DeleteItem", () => {
    const [id] = resolverFnEntry();
    const stmts = statementsOfFunction(id).filter((s) =>
      mentions(s, policiesTableId()),
    );
    expect(stmts.length).toBeGreaterThan(0);
    const actions = stmts.flatMap(actionsOf).sort();
    expect([...new Set(actions)]).toEqual([
      "dynamodb:DeleteItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
    ]);
    for (const s of stmts) {
      expect(s.Effect).toBe("Allow");
      expect(JSON.stringify(s.Resource)).not.toContain("/index/");
      expect(s.Resource).not.toBe("*");
    }
  });

  test("it has no Scan, UpdateItem, batch or wildcard action on any table", () => {
    const [id] = resolverFnEntry();
    const all = statementsOfFunction(id).flatMap(actionsOf);
    for (const forbidden of [
      "dynamodb:Scan",
      "dynamodb:UpdateItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:BatchGetItem",
      "dynamodb:*",
      "*",
    ]) {
      expect(all).not.toContain(forbidden);
    }
  });

  test("on the governance ledger it can only PutItem (append an audit row)", () => {
    const [id] = resolverFnEntry();
    const stmts = statementsOfFunction(id).filter((s) =>
      mentions(s, ledgerTableId()),
    );
    expect(stmts).toHaveLength(1);
    expect(actionsOf(stmts[0])).toEqual(["dynamodb:PutItem"]);
    expect(JSON.stringify(stmts[0].Resource)).not.toContain("/index/");
  });

  test("its only statements are the policies table, the ledger, the log group and the live-membership check", () => {
    const [id] = resolverFnEntry();
    const others = statementsOfFunction(id).filter(
      (s) =>
        !mentions(s, policiesTableId()) &&
        !mentions(s, ledgerTableId()) &&
        !actionsOf(s).every((a) => a.startsWith("logs:")),
    );
    // CIT-801: one parameter read and GetItem on the membership row.
    expect(others.map((s) => actionsOf(s).join(",")).sort()).toEqual([
      "dynamodb:GetItem",
      "ssm:GetParameter",
    ]);
  });

  test("the policies table is granted to the worker (read-only) and this resolver, and to no one else", () => {
    const id = policiesTableId();
    const holders = Object.entries(
      template.findResources("AWS::IAM::Policy") as Record<string, PolicyRes>,
    )
      .filter(([, p]) =>
        JSON.stringify(p.Properties.PolicyDocument).includes(id),
      )
      .map(([logicalId]) => logicalId);
    expect(holders).toHaveLength(2);
    expect(holders.some((h) => /WorkerAgentWrapper/.test(h))).toBe(true);
    expect(holders.some((h) => /ApprovalPolicyResolver/.test(h))).toBe(true);
  });

  test("APPROVAL_POLICIES_TABLE is set on the worker and this resolver only (not on the governance UI resolver)", () => {
    const withEnv = Object.entries(
      template.findResources("AWS::Lambda::Function") as Record<string, FnRes>,
    )
      .filter(
        ([, fn]) =>
          fn.Properties?.Environment?.Variables?.APPROVAL_POLICIES_TABLE !==
          undefined,
      )
      .map(([, fn]) => fn.Properties.Handler as string);
    expect(withEnv.sort()).toEqual([
      "approval-policy-resolver.handler",
      "index.lambda_handler",
    ]);
  });

  describe("AppSync wiring", () => {
    const dataSource = () => {
      const ds = template.findResources("AWS::AppSync::DataSource", {
        Properties: { Name: "ApprovalPolicyLambdaDataSource" },
      });
      expect(Object.keys(ds)).toHaveLength(1);
      return Object.entries(ds)[0] as [string, DataSourceRes];
    };

    test("a Lambda data source points at the resolver function", () => {
      const [fnId] = resolverFnEntry();
      const [, ds] = dataSource();
      expect(ds.Properties.Type).toBe("AWS_LAMBDA");
      expect(
        ds.Properties.LambdaConfig.LambdaFunctionArn["Fn::GetAtt"][0],
      ).toBe(fnId);
    });

    test.each([
      ["Query", "listApprovalPolicies"],
      ["Mutation", "putApprovalPolicy"],
      ["Mutation", "deleteApprovalPolicy"],
    ])("%s.%s resolves through that data source", (typeName, fieldName) => {
      const [dsId] = dataSource();
      template.hasResourceProperties("AWS::AppSync::Resolver", {
        TypeName: typeName,
        FieldName: fieldName,
        DataSourceName: { "Fn::GetAtt": [dsId, "Name"] },
      });
    });

    test("exactly those three fields use the data source", () => {
      const [dsId] = dataSource();
      const bound = Object.values(
        template.findResources("AWS::AppSync::Resolver") as Record<
          string,
          ResolverRes
        >,
      ).filter(
        (r) => r.Properties.DataSourceName?.["Fn::GetAtt"]?.[0] === dsId,
      );
      expect(
        bound
          .map((r) => `${r.Properties.TypeName}.${r.Properties.FieldName}`)
          .sort(),
      ).toEqual([
        "Mutation.deleteApprovalPolicy",
        "Mutation.putApprovalPolicy",
        "Query.listApprovalPolicies",
      ]);
    });

    test("only AppSync may invoke the resolver (data source role)", () => {
      const [fnId] = resolverFnEntry();
      const policies = Object.values(
        template.findResources("AWS::IAM::Policy") as Record<string, PolicyRes>,
      ).filter((p) =>
        (p.Properties.Roles as Array<{ Ref?: string }>).some((r) =>
          /ApprovalPolicyDataSourceRole/.test(r.Ref ?? ""),
        ),
      );
      expect(policies).toHaveLength(1);
      const stmts = policies[0].Properties.PolicyDocument.Statement;
      expect(stmts).toHaveLength(1);
      expect(stmts[0]).toMatchObject({
        Action: "lambda:InvokeFunction",
        Effect: "Allow",
      });
      // The function ARN and its qualified (version/alias) form, nothing else.
      const resources = JSON.stringify(stmts[0].Resource);
      expect(resources).toContain(fnId);
      expect(resources.match(/ApprovalPolicyResolverFn/g)?.length).toBe(
        resources.match(/Fn::GetAtt/g)?.length,
      );
    });
  });
});
