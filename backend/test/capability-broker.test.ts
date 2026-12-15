/**
 * capability-broker.test.ts — CIT-783: the CDK side of the broker framework.
 *
 * Every grant and the function URL are read from the synthesised template, and
 * the stack goes through the AwsSolutions pack with the real stack-wide
 * suppression list and the real tracing aspect. Nothing here deploys.
 */
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { AwsSolutionsChecks } from "cdk-nag";
import {
  CapabilityBroker,
  CapabilityCountersTable,
  capabilityFunctionName,
} from "../lib/capability-broker";
import { appLambdaSuppressions } from "../lib/nag-app-suppressions";
import {
  AppliesToAwareChecks,
  NagSuppressions,
} from "../lib/nag-suppressions-compat";
import { EnableLambdaTracing } from "../lib/tracing-aspect";
import {
  AGENT_RECORD_KEY_ATTRIBUTE,
  AGENT_RECORD_READ_ATTRIBUTES,
  COUNTER_KEY_ATTRIBUTE,
  COUNTER_TTL_ATTRIBUTE,
  INTEGRATION_ID_INDEX,
} from "../src/capabilities/constants";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ENV = "test";

function build(options: { nag?: boolean } = {}) {
  const app = new cdk.App();
  if (options.nag) {
    cdk.Validations.of(app).addPlugins(
      new AppliesToAwareChecks(new AwsSolutionsChecks(app, { verbose: false })),
    );
  }
  const stack = new cdk.Stack(app, "CapStack", {
    env: { account: ACCOUNT, region: REGION },
  });
  const counters = new CapabilityCountersTable(stack, "Counters", {
    environment: ENV,
  });
  const broker = new CapabilityBroker(stack, "TestBroker", {
    environment: ENV,
    capability: "test",
    code: lambda.Code.fromInline("exports.handler = async () => ({})"),
    handler: "index.handler",
    countersTable: counters.table,
    integrationsTableName: `citadel-integrations-${ENV}`,
    governanceLedgerTableName: `citadel-governance-ledger-${ENV}`,
  });
  if (options.nag) {
    cdk.Aspects.of(stack).add(new EnableLambdaTracing());
    NagSuppressions.addStackSuppressions(stack, appLambdaSuppressions, true);
  }
  return { app, stack, counters, broker };
}

function statements(template: Template): {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}[] {
  const policies = template.findResources("AWS::IAM::Policy");
  return Object.values(policies).flatMap(
    (p) =>
      (p as { Properties: { PolicyDocument: { Statement: never[] } } })
        .Properties.PolicyDocument.Statement,
  );
}

/** Renders a template value to a string, with the partition reference as "aws". */
function render(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    const join = (value as { "Fn::Join"?: [string, unknown[]] })["Fn::Join"];
    if (join) {
      return join[1]
        .map((part) =>
          part !== null &&
          typeof part === "object" &&
          (part as { Ref?: string }).Ref === "AWS::Partition"
            ? "aws"
            : part,
        )
        .join(join[0]);
    }
  }
  return value;
}

function arnOf(name: string): string {
  return `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${name}`;
}

describe("the broker function URL", () => {
  const template = Template.fromStack(build().stack);

  test("there is exactly one function URL and its auth type is AWS_IAM", () => {
    template.resourceCountIs("AWS::Lambda::Url", 1);
    template.hasResourceProperties("AWS::Lambda::Url", {
      AuthType: "AWS_IAM",
    });
  });

  test("the URL is the only way in: no Lambda permission of any kind is added", () => {
    // A principal that holds lambda:InvokeFunction on the function could hand it a
    // forged request context, so the construct grants no invoke permission at all.
    template.resourceCountIs("AWS::Lambda::Permission", 0);
    template.resourceCountIs("AWS::Lambda::EventSourceMapping", 0);
  });

  test("the function is named in the citadel-cap family the integration roles may invoke", () => {
    const name = capabilityFunctionName("test", ENV);
    expect(name).toBe("citadel-cap-test-test");
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: name,
    });
  });

  test("the function gets the four table names and no secret", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Environment: {
        Variables: Match.objectLike({
          INTEGRATIONS_TABLE: `citadel-integrations-${ENV}`,
          AGENT_CONFIG_TABLE: `citadel-agents-${ENV}`,
          CAPABILITY_COUNTERS_TABLE: {
            Ref: Match.stringLikeRegexp("Counters"),
          },
          GOVERNANCE_LEDGER_TABLE: `citadel-governance-ledger-${ENV}`,
        }),
      },
    });
  });
});

describe("the broker role holds the narrowest grants that work", () => {
  const template = Template.fromStack(build().stack);

  test("exactly four statements: Query on the index, GetItem on the agent table, UpdateItem on the counters, PutItem on the ledger", () => {
    const own = statements(template).filter((s) =>
      JSON.stringify(s.Action).includes("dynamodb:"),
    );
    expect(own).toHaveLength(4);
    const byAction = Object.fromEntries(
      own.map((s) => [JSON.stringify(s.Action), s]),
    );
    expect(Object.keys(byAction).sort()).toEqual([
      '"dynamodb:GetItem"',
      '"dynamodb:PutItem"',
      '"dynamodb:Query"',
      '"dynamodb:UpdateItem"',
    ]);
    // CIT-826: one read action on the agent config table, which holds the
    // record of the signed agent. No Query, no Scan, no write, and no index.
    expect(render(byAction['"dynamodb:GetItem"'].Resource)).toBe(
      arnOf(`citadel-agents-${ENV}`),
    );
    expect(render(byAction['"dynamodb:Query"'].Resource)).toBe(
      `${arnOf(`citadel-integrations-${ENV}`)}/index/${INTEGRATION_ID_INDEX}`,
    );
    expect(render(byAction['"dynamodb:PutItem"'].Resource)).toBe(
      arnOf(`citadel-governance-ledger-${ENV}`),
    );
    // The counters table is the stack's own, so its ARN is a template reference.
    expect(JSON.stringify(byAction['"dynamodb:UpdateItem"'].Resource)).toMatch(
      /Counters.*Table.*Arn/,
    );
  });

  test("no statement uses a wildcard resource or a wildcard action", () => {
    for (const s of statements(template)) {
      expect(JSON.stringify(s.Resource)).not.toMatch(/"\*"/);
      expect(JSON.stringify(s.Action)).not.toMatch(/\*/);
    }
  });

  test("it can neither assume roles nor read secrets nor call IAM", () => {
    const actions = statements(template)
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
      .join(" ");
    expect(actions).not.toMatch(/sts:|secretsmanager:|iam:|kms:/);
  });

  test("the ledger table is write-only through PutItem (it is append-only)", () => {
    const ledger = statements(template).filter(
      (s) => render(s.Resource) === arnOf(`citadel-governance-ledger-${ENV}`),
    );
    expect(ledger).toHaveLength(1);
    expect(ledger[0].Action).toBe("dynamodb:PutItem");
  });

  test("the agent config table is read by GetItem only (CIT-826)", () => {
    const onAgents = statements(template).filter((s) =>
      JSON.stringify(s.Resource).includes(`table/citadel-agents-${ENV}`),
    );
    expect(onAgents).toHaveLength(1);
    expect(onAgents[0].Action).toBe("dynamodb:GetItem");
  });

  test("the agent record read is limited to the attributes the broker projects (CIT-830)", () => {
    const [stmt] = statements(template).filter((s) =>
      JSON.stringify(s.Resource).includes(`table/citadel-agents-${ENV}`),
    ) as { Condition?: Record<string, Record<string, unknown>> }[];
    const condition = stmt.Condition ?? {};
    // The two attributes the broker reads, plus the key the caller itself names.
    expect(AGENT_RECORD_READ_ATTRIBUTES).toEqual(["orgId", "config"]);
    expect(
      [
        ...(condition["ForAllValues:StringEquals"]?.[
          "dynamodb:Attributes"
        ] as string[]),
      ].sort(),
    ).toEqual(
      [AGENT_RECORD_KEY_ATTRIBUTE, ...AGENT_RECORD_READ_ATTRIBUTES].sort(),
    );
    // ForAllValues is true for a request that names no attributes, so a
    // projection must be mandatory.
    expect(condition.Null).toEqual({ "dynamodb:Attributes": "false" });
    expect(condition.StringEqualsIfExists).toEqual({
      "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
    });
  });

  test("the integrations table itself is not readable, only its index", () => {
    const onTable = statements(template).filter(
      (s) => render(s.Resource) === arnOf(`citadel-integrations-${ENV}`),
    );
    expect(onTable).toHaveLength(0);
  });
});

describe("the counters table", () => {
  const template = Template.fromStack(build().stack);

  test("is keyed and expired by the attributes the handler uses", () => {
    template.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: `citadel-capability-counters-${ENV}`,
      KeySchema: [{ AttributeName: COUNTER_KEY_ATTRIBUTE, KeyType: "HASH" }],
      TimeToLiveSpecification: {
        AttributeName: COUNTER_TTL_ATTRIBUTE,
        Enabled: true,
      },
      BillingMode: "PAY_PER_REQUEST",
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
    });
  });
});

describe("the broker passes the AwsSolutions pack under the real suppressions", () => {
  test("synthesises with no unsuppressed finding", () => {
    const { app } = build({ nag: true });
    expect(() => app.synth()).not.toThrow();
  });

  test("bite-proof: a wildcard grant on the broker role does fail the same check", () => {
    const { app, broker } = build({ nag: true });
    broker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["secretsmanager:GetSecretValue"],
        resources: ["*"],
      }),
    );
    expect(() => app.synth()).toThrow();
  });
});
