/**
 * CIT-788: the cap-mcp broker as the arbiter stack synthesises it.
 *
 * Every fact is read from the template: the function and its URL, the exact
 * grants of its role, its environment, and what is NOT granted. Nothing here
 * deploys or calls AWS.
 */
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import { Template } from "aws-cdk-lib/assertions";
import { ENV, synthAllStacks } from "./helpers/synth-all-stacks";

const FUNCTION_NAME = "citadel-cap-mcp-test";

type Stmt = { Effect: string; Action: string | string[]; Resource: unknown };
type Resource = { Properties: Record<string, unknown> };
type Ref = { Ref?: string };
type PolicyProps = { Roles: Ref[]; PolicyDocument: { Statement: Stmt[] } };
type FunctionProps = {
  FunctionName: string;
  Handler: string;
  Role: { "Fn::GetAtt": string[] };
  Environment: { Variables: Record<string, unknown> };
};

let template: Template;

beforeAll(() => {
  template = synthAllStacks().templates.arbiter;
});

function brokerFunction(): { id: string; props: FunctionProps } {
  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { FunctionName: FUNCTION_NAME },
  });
  const ids = Object.keys(fns);
  expect(ids).toHaveLength(1);
  return { id: ids[0], props: fns[ids[0]].Properties as FunctionProps };
}

function roleStatements(): Stmt[] {
  const { props } = brokerFunction();
  const roleId = props.Role["Fn::GetAtt"][0] as string;
  return Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
    (p) => {
      const props = (p as Resource).Properties as unknown as PolicyProps;
      return props.Roles.some((r) => r.Ref === roleId)
        ? props.PolicyDocument.Statement
        : [];
    },
  );
}

const actionsOf = (s: Stmt) => ([] as string[]).concat(s.Action);

describe("the MCP broker function", () => {
  test("is named in the citadel-cap family and runs the cap-mcp handler from the shared lambda bundle", () => {
    const { props } = brokerFunction();
    expect(props.FunctionName).toBe(FUNCTION_NAME);
    expect(props.Handler).toBe("cap-mcp-broker.handler");
  });

  test("its environment names the tables it uses and the account it serves", () => {
    const env = brokerFunction().props.Environment.Variables;
    expect(env).toMatchObject({
      INTEGRATIONS_TABLE: "citadel-integrations-test",
      GOVERNANCE_LEDGER_TABLE: "citadel-governance-ledger-test",
      ACCOUNT_ID: ENV.account,
    });
    expect(env.CAPABILITY_COUNTERS_TABLE).toBeDefined();
  });

  test("its only way in is a function URL with AWS_IAM auth, and no Lambda permission is added", () => {
    const { id } = brokerFunction();
    const urls = Object.values(
      template.findResources("AWS::Lambda::Url"),
    ).filter((u) =>
      JSON.stringify((u as Resource).Properties.TargetFunctionArn).includes(id),
    ) as Resource[];
    expect(urls).toHaveLength(1);
    expect(urls[0].Properties.AuthType).toBe("AWS_IAM");
    const permissions = Object.values(
      template.findResources("AWS::Lambda::Permission"),
    ).filter((p) =>
      JSON.stringify((p as Resource).Properties.FunctionName).includes(id),
    );
    expect(permissions).toHaveLength(0);
  });

  test("its time limit leaves room for the 18 s session budget and the framework's own calls", () => {
    const { id } = brokerFunction();
    const fn = template.toJSON().Resources[id] as {
      Properties: { Timeout: number };
    };
    expect(fn.Properties.Timeout).toBeGreaterThanOrEqual(30);
  });

  test("the URL is published as an output", () => {
    template.hasOutput("CapMcpBrokerUrl", {});
  });
});

describe("the grants of the MCP broker role", () => {
  test("it may read secrets named /citadel/integrations/<org>/cap-mcp/ and no others", () => {
    const secretStatements = roleStatements().filter((s) =>
      actionsOf(s).some((a) => a.startsWith("secretsmanager:")),
    );
    expect(secretStatements).toHaveLength(1);
    expect(actionsOf(secretStatements[0])).toEqual([
      "secretsmanager:GetSecretValue",
    ]);
    expect(secretStatements[0].Resource).toBe(
      `arn:aws:secretsmanager:${ENV.region}:${ENV.account}:secret:/citadel/integrations/*/cap-mcp/*`,
    );
  });

  test("it holds no grant on the cap-http secrets of the HTTP broker", () => {
    const resources = roleStatements().flatMap((s) =>
      actionsOf(s).some((a) => a.startsWith("secretsmanager:"))
        ? ([] as unknown[]).concat(s.Resource)
        : [],
    );
    expect(resources.join(",")).not.toContain("cap-http");
  });

  test("it holds no write grant on secrets, no IAM, no STS and no invoke permission", () => {
    const actions = roleStatements().flatMap(actionsOf);
    for (const forbidden of [
      "secretsmanager:PutSecretValue",
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:ListSecrets",
      "sts:AssumeRole",
      "lambda:InvokeFunction",
      "lambda:InvokeFunctionUrl",
    ]) {
      expect(actions).not.toContain(forbidden);
    }
    expect(actions.filter((a) => a.startsWith("iam:"))).toEqual([]);
    expect(actions.filter((a) => a === "*" || a.endsWith(":*"))).toEqual([]);
  });

  test("no statement of the role has a wildcard resource", () => {
    for (const s of roleStatements()) {
      const resources = ([] as unknown[]).concat(s.Resource);
      expect(resources).not.toContain("*");
    }
  });

  test("its dynamodb grants are the framework's four (CIT-826 added GetItem on the agent config table), each on one resource", () => {
    const ddb = roleStatements().filter((s) =>
      actionsOf(s).some((a) => a.startsWith("dynamodb:")),
    );
    const byAction = new Map(ddb.map((s) => [actionsOf(s).join(","), s]));
    expect([...byAction.keys()].sort()).toEqual([
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
    ]);
    for (const s of ddb) {
      expect(([] as unknown[]).concat(s.Resource)).toHaveLength(1);
    }
  });

  test("the shared counters table exists once, with a ttl", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "citadel-capability-counters-test",
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    });
    template.resourcePropertiesCountIs(
      "AWS::DynamoDB::Table",
      { TableName: "citadel-capability-counters-test" },
      1,
    );
  });
});

describe("the agent record read of the mcp broker role (CIT-830)", () => {
  test("GetItem on the agent config table is limited to the projected attributes and needs a projection", () => {
    const reads = roleStatements().filter(
      (s) =>
        actionsOf(s).includes("dynamodb:GetItem") &&
        JSON.stringify(s.Resource).includes("citadel-agents-"),
    ) as (Stmt & { Condition?: Record<string, Record<string, unknown>> })[];
    expect(reads).toHaveLength(1);
    const condition = reads[0].Condition ?? {};
    expect(
      [
        ...(condition["ForAllValues:StringEquals"]?.[
          "dynamodb:Attributes"
        ] as string[]),
      ].sort(),
    ).toEqual(["agentId", "config", "orgId"]);
    expect(condition.Null).toEqual({ "dynamodb:Attributes": "false" });
    expect(condition.StringEqualsIfExists).toEqual({
      "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
    });
  });
});
