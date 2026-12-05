/**
 * CIT-032: BackendStack wiring for supervisor orchestration approvals.
 *
 * The execution resolver reads the arbiter's orchestration table to list and
 * decide parked supervisor orchestrations. The table lives in ArbiterStack,
 * which already depends on BackendStack (bus, agent table), so BackendStack
 * cannot take the table as a construct without a cycle: it references it by
 * its deterministic name instead. Least privilege: GetItem and Scan on that one
 * table, never a write (the supervisor alone writes the row).
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";

const assetDirs = [
  path.resolve(__dirname, "../src/schema"),
  path.resolve(__dirname, "../dist/lambda"),
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of assetDirs) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import { orchestrationTableName } from "../lib/orchestration-table-name";

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
};
type CfnResource = {
  Type: string;
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt": string[] };
    Environment?: { Variables?: Record<string, unknown> };
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
  };
};

describe("BackendStack — execution resolver reads the orchestration table (CIT-032)", () => {
  const TABLE = "citadel-agent-orchestration-test";
  let resources: Record<string, CfnResource>;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackOrch", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources as Record<
      string,
      CfnResource
    >;
  });

  function resolverFunction(): CfnResource {
    const found = Object.values(resources).filter(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        r.Properties?.Handler === "execution-resolver.handler",
    );
    expect(found).toHaveLength(1);
    return found[0];
  }

  function resolverStatements(): Statement[] {
    const roleId = resolverFunction().Properties!.Role!["Fn::GetAtt"][0];
    const out: Statement[] = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      if (!(r.Properties?.Roles ?? []).some((x) => x.Ref === roleId)) continue;
      out.push(...(r.Properties?.PolicyDocument?.Statement ?? []));
    }
    return out;
  }

  const actionsOf = (s: Statement) => ([] as string[]).concat(s.Action);
  const onOrchestrationTable = (s: Statement) =>
    JSON.stringify(s.Resource).includes(TABLE);

  test("the table name is the one ArbiterStack gives its table", () => {
    expect(orchestrationTableName("test")).toBe(TABLE);
    const arbiterSource = fs.readFileSync(
      path.resolve(__dirname, "../lib/arbiter-stack.ts"),
      "utf-8",
    );
    expect(arbiterSource).toContain(
      "tableName: orchestrationTableName(props.environment)",
    );
  });

  test("ORCHESTRATION_TABLE env names the table", () => {
    expect(
      resolverFunction().Properties?.Environment?.Variables?.[
        "ORCHESTRATION_TABLE"
      ],
    ).toBe(TABLE);
  });

  test("grants GetItem and Scan on that table and nothing else", () => {
    const statements = resolverStatements().filter(onOrchestrationTable);
    expect(statements).toHaveLength(1);
    expect(statements[0].Effect).toBe("Allow");
    expect(actionsOf(statements[0]).sort()).toEqual([
      "dynamodb:GetItem",
      "dynamodb:Scan",
    ]);
  });

  test("the grant names the table ARN, never a wildcard or an index", () => {
    const [statement] = resolverStatements().filter(onOrchestrationTable);
    const resource = JSON.stringify(statement.Resource);
    expect(resource).not.toContain("*");
    expect(resource).not.toContain("/index/");
    expect(resource).toContain(`table/${TABLE}`);
  });

  test("no statement on the resolver can write the orchestration table", () => {
    const writers = resolverStatements().filter(
      (s) =>
        onOrchestrationTable(s) &&
        actionsOf(s).some((a) =>
          /Put|Update|Delete|BatchWrite|TransactWrite|\*/.test(a),
        ),
    );
    expect(writers).toEqual([]);
  });
});
