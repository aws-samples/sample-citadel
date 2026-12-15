/**
 * CIT-786: the cap-mail broker as the arbiter stack synthesises it with no
 * sender configured, which is the state of an environment that has no verified
 * sender identity. Every fact is read from the template. Nothing here deploys
 * or calls AWS.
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
import { synthAllStacks } from "./helpers/synth-all-stacks";

const FUNCTION_NAME = "citadel-cap-mail-test";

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
let saved: Record<string, string | undefined>;

beforeAll(() => {
  saved = {
    CAP_MAIL_FROM_ADDRESS: process.env.CAP_MAIL_FROM_ADDRESS,
  };
  delete process.env.CAP_MAIL_FROM_ADDRESS;
  template = synthAllStacks().templates.arbiter;
});

afterAll(() => {
  if (saved.CAP_MAIL_FROM_ADDRESS !== undefined) {
    process.env.CAP_MAIL_FROM_ADDRESS = saved.CAP_MAIL_FROM_ADDRESS;
  }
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

describe("the mail broker function in the arbiter stack", () => {
  test("is named in the citadel-cap family and runs the cap-mail handler from the shared lambda bundle", () => {
    const { props } = brokerFunction();
    expect(props.FunctionName).toBe(FUNCTION_NAME);
    expect(props.Handler).toBe("cap-mail-broker.handler");
  });

  test("names the tables it uses and has no sender in its environment", () => {
    const env = brokerFunction().props.Environment.Variables;
    expect(env).toMatchObject({
      INTEGRATIONS_TABLE: "citadel-integrations-test",
      GOVERNANCE_LEDGER_TABLE: "citadel-governance-ledger-test",
    });
    expect(env.CAPABILITY_COUNTERS_TABLE).toBeDefined();
    expect(env.CAP_MAIL_FROM_ADDRESS).toBeUndefined();
    expect(env.CAP_MAIL_CONFIGURATION_SET).toBeUndefined();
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
    template.hasOutput("CapMailBrokerUrl", {});
  });

  test("its role holds the framework's four dynamodb grants and nothing else", () => {
    const stmts = roleStatements().filter(
      (s) =>
        !actionsOf(s).some(
          (a) => a.startsWith("logs:") || a.startsWith("xray:"),
        ),
    );
    const actions = stmts.flatMap(actionsOf).sort();
    expect(actions).toEqual([
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
    ]);
    for (const s of roleStatements()) {
      expect(([] as unknown[]).concat(s.Resource)).not.toContain("*");
    }
  });

  test("with no sender there is no SES configuration set and no SES grant anywhere in the stack", () => {
    template.resourceCountIs("AWS::SES::ConfigurationSet", 0);
    const sesActions = Object.values(template.findResources("AWS::IAM::Policy"))
      .flatMap((p) => (p as Resource).Properties as unknown as PolicyProps)
      .flatMap((p) => p.PolicyDocument.Statement)
      .flatMap(actionsOf)
      .filter((a) => a.startsWith("ses:"));
    expect(sesActions).toEqual([]);
  });
});

describe("the agent record read of the mail broker role (CIT-830)", () => {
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
