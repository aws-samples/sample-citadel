/**
 * CIT-787: the cap-docparse broker and its parser Lambda as the arbiter stack
 * synthesises them.
 *
 * Every fact is read from the template: the two functions, the exact grants of
 * both roles, their environments, and what is NOT granted. Nothing here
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

const BROKER = "citadel-cap-docparse-test";
const PARSER = "citadel-docparse-parser-test";

type Stmt = { Effect: string; Action: string | string[]; Resource: unknown };
type Resource = { Properties: Record<string, unknown> };
type Ref = { Ref?: string };
type PolicyProps = { Roles: Ref[]; PolicyDocument: { Statement: Stmt[] } };
type FunctionProps = {
  FunctionName: string;
  Handler: string;
  Runtime: string;
  Architectures: string[];
  Layers?: unknown[];
  MemorySize: number;
  Timeout: number;
  Role: { "Fn::GetAtt": string[] };
  Environment?: { Variables: Record<string, unknown> };
};

let template: Template;

beforeAll(() => {
  template = synthAllStacks().templates.arbiter;
});

function fn(name: string): { id: string; props: FunctionProps } {
  const fns = template.findResources("AWS::Lambda::Function", {
    Properties: { FunctionName: name },
  });
  const ids = Object.keys(fns);
  expect(ids).toHaveLength(1);
  return { id: ids[0], props: fns[ids[0]].Properties as FunctionProps };
}

function roleStatements(name: string): Stmt[] {
  const roleId = fn(name).props.Role["Fn::GetAtt"][0] as string;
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
const resourcesOf = (s: Stmt) => ([] as unknown[]).concat(s.Resource);

describe("the parser function", () => {
  test("is a Python function on the layer, named for the environment, on arm64", () => {
    const { props } = fn(PARSER);
    expect(props.Handler).toBe("docparse_index.handler");
    expect(props.Runtime).toMatch(/^python/);
    expect(props.Architectures).toEqual(["arm64"]);
    expect(props.Layers).toHaveLength(1);
    template.hasResourceProperties("AWS::Lambda::LayerVersion", {
      LayerName: "citadel-docparse-test",
    });
  });

  test("has a time cap above the parser's own limit and below the broker's", () => {
    const { props } = fn(PARSER);
    expect(props.Timeout).toBe(25);
    expect(props.Timeout).toBeGreaterThan(20);
    expect(props.Timeout).toBeLessThan(fn(BROKER).props.Timeout);
  });

  test("holds no grant of its own at all: no inline policy statement", () => {
    expect(roleStatements(PARSER)).toEqual([]);
  });

  test("has no environment settings, so no table, bucket or secret is named to it", () => {
    expect(fn(PARSER).props.Environment).toBeUndefined();
  });

  test("has no function URL and no resource policy", () => {
    const { id } = fn(PARSER);
    const urls = Object.values(
      template.findResources("AWS::Lambda::Url"),
    ).filter((u) =>
      JSON.stringify((u as Resource).Properties.TargetFunctionArn).includes(id),
    );
    expect(urls).toHaveLength(0);
    const permissions = Object.values(
      template.findResources("AWS::Lambda::Permission"),
    ).filter((p) =>
      JSON.stringify((p as Resource).Properties.FunctionName).includes(id),
    );
    expect(permissions).toHaveLength(0);
  });

  test("is not in the citadel-cap family, so no integration can name it as a broker", () => {
    expect(PARSER.startsWith("citadel-cap-")).toBe(false);
  });
});

describe("the broker function", () => {
  test("is named in the citadel-cap family and runs the cap-docparse handler from the shared lambda bundle", () => {
    const { props } = fn(BROKER);
    expect(props.Handler).toBe("cap-docparse-broker.handler");
  });

  test("its environment names the parser, the tables it uses and nothing secret", () => {
    const env = fn(BROKER).props.Environment?.Variables ?? {};
    expect(env).toMatchObject({
      DOCPARSE_PARSER_FUNCTION: PARSER,
      DATASTORES_TABLE: "citadel-datastores-test",
      INTEGRATIONS_TABLE: "citadel-integrations-test",
      GOVERNANCE_LEDGER_TABLE: "citadel-governance-ledger-test",
    });
    expect(env.CAPABILITY_COUNTERS_TABLE).toBeDefined();
  });

  test("its environment names the account that holds the twin roles, from the stack", () => {
    const env = fn(BROKER).props.Environment?.Variables ?? {};
    expect(env.DOCPARSE_ACCOUNT_ID).toBe(ENV.account);
  });

  test("its role ARN is published in SSM so the data store resolver can trust it on a twin role", () => {
    const params = Object.values(
      template.findResources("AWS::SSM::Parameter"),
    ).filter(
      (p) =>
        (p as Resource).Properties.Name ===
        "/citadel/docparse-broker-role-test",
    ) as Resource[];
    expect(params).toHaveLength(1);
    expect(params[0].Properties.Type).toBe("String");
    const roleId = fn(BROKER).props.Role["Fn::GetAtt"][0];
    expect(params[0].Properties.Value).toEqual({
      "Fn::GetAtt": [roleId, "Arn"],
    });
  });

  test("its only way in is a function URL with AWS_IAM auth, and no Lambda permission is added", () => {
    const { id } = fn(BROKER);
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

  test("the URL is published as an output", () => {
    const outputs = Object.keys(template.toJSON().Outputs ?? {});
    expect(
      outputs.filter((k) => k.includes("CapDocparseBrokerUrl")),
    ).toHaveLength(1);
  });
});

describe("the grants of the broker role", () => {
  test("it may invoke the parser function and no other function", () => {
    const invoke = roleStatements(BROKER).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("lambda:")),
    );
    expect(invoke).toHaveLength(1);
    expect(actionsOf(invoke[0])).toEqual(["lambda:InvokeFunction"]);
    expect(resourcesOf(invoke[0])).toHaveLength(1);
    const parserId = fn(PARSER).id;
    expect(JSON.stringify(invoke[0].Resource)).toContain(parserId);
    expect(JSON.stringify(invoke[0].Resource)).not.toContain("*");
  });

  test("it may call Textract on bytes (DetectDocumentText) and no other Textract action", () => {
    const textract = roleStatements(BROKER).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("textract:")),
    );
    expect(textract).toHaveLength(1);
    expect(actionsOf(textract[0])).toEqual(["textract:DetectDocumentText"]);
  });

  test("its one STS grant is AssumeRole on the read-only twin roles of the data stores (citadel-ds-ro-*), and on no other role", () => {
    const sts = roleStatements(BROKER).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("sts:")),
    );
    expect(sts).toHaveLength(1);
    expect(sts[0].Effect).toBe("Allow");
    expect(actionsOf(sts[0])).toEqual(["sts:AssumeRole"]);
    // arn:<partition>:iam::<account>:role/citadel-ds-ro-*, as a join on the partition
    expect(resourcesOf(sts[0])).toHaveLength(1);
    expect(JSON.stringify(sts[0].Resource)).toBe(
      `{"Fn::Join":["",["arn:",{"Ref":"AWS::Partition"},":iam::${ENV.account}:role/citadel-ds-ro-*"]]}`,
    );
    expect((sts[0] as { Condition?: unknown }).Condition).toBeUndefined();
  });

  test("it holds no S3, no IAM, no secrets and no wildcard action", () => {
    const actions = roleStatements(BROKER).flatMap(actionsOf);
    expect(actions.filter((a) => a.startsWith("s3:"))).toEqual([]);
    expect(actions.filter((a) => a.startsWith("iam:"))).toEqual([]);
    expect(actions.filter((a) => a.startsWith("secretsmanager:"))).toEqual([]);
    expect(actions.filter((a) => a.startsWith("kms:"))).toEqual([]);
    expect(actions).not.toContain("lambda:InvokeFunctionUrl");
    expect(actions.filter((a) => a === "*" || a.endsWith(":*"))).toEqual([]);
  });

  test("the only statement on a wildcard resource is DetectDocumentText", () => {
    const wild = roleStatements(BROKER).filter((s) =>
      resourcesOf(s).includes("*"),
    );
    expect(wild.map(actionsOf)).toEqual([["textract:DetectDocumentText"]]);
  });

  test("the only resource wildcard besides Textract is the twin family's name suffix", () => {
    const wild = roleStatements(BROKER).filter(
      (s) =>
        !resourcesOf(s).includes("*") &&
        resourcesOf(s).some((r) => JSON.stringify(r).includes("*")),
    );
    expect(wild.map(actionsOf)).toEqual([["sts:AssumeRole"]]);
  });

  test("its dynamodb grants are the framework's four on one resource each, plus Query on the OrgIndex of the data stores table only", () => {
    const ddb = roleStatements(BROKER).filter((s) =>
      actionsOf(s).some((a) => a.startsWith("dynamodb:")),
    );
    const queries = ddb.filter((s) => actionsOf(s).includes("dynamodb:Query"));
    expect(queries).toHaveLength(2);
    const orgIndex = queries.find((s) =>
      JSON.stringify(s.Resource).includes("citadel-datastores-test"),
    );
    expect(JSON.stringify(orgIndex?.Resource)).toContain(
      `:dynamodb:${ENV.region}:${ENV.account}:table/citadel-datastores-test/index/OrgIndex"`,
    );
    const other = ddb.filter((s) => s !== orgIndex);
    expect(other.flatMap(actionsOf).sort()).toEqual([
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:UpdateItem",
    ]);
    for (const s of ddb) expect(resourcesOf(s)).toHaveLength(1);
  });
});

describe("the agent record read of the docparse broker role (CIT-830)", () => {
  test("GetItem on the agent config table is limited to the projected attributes and needs a projection", () => {
    const reads = roleStatements(BROKER).filter(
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
