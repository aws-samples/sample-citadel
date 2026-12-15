/**
 * CIT-217 slice 2: the arbiter Lambdas that load governance state (worker,
 * step runner, supervisor, workflow timeout watchdog) read an organisation's
 * enforcement-mode override from the organisation table.
 *
 * The same four also resolve the deployment enforcement mode and grandfathering
 * cutoff from SSM (`/citadel/governance/enforce/<env>` and
 * `/citadel/governance/effective_at/<env>`), which needs `ENVIRONMENT` and a
 * GetParameter grant. Without them a function resolves the deployment mode to
 * 'strict' and the per-organisation override is not consulted.
 *
 * The organisation table also holds `EXTERNAL_ID#<name>` rows whose
 * `externalId` attribute is a per-tenant STS secret, so a table-wide read
 * grant would let a compromised worker read other tenants' external ids. The
 * grant is therefore GetItem only, restricted with `dynamodb:Attributes` to
 * the five attributes the reader projects, and `Null: dynamodb:Attributes:
 * false` makes a ProjectionExpression mandatory (with `ForAllValues` alone, a
 * request that names no attributes would satisfy the condition).
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as appsync from "aws-cdk-lib/aws-appsync";
import { Bucket } from "aws-cdk-lib/aws-s3";
import * as fs from "fs";
import * as path from "path";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

const ORG_TABLE_NAME = "citadel-organisations-test";
const GOVERNED_FUNCTIONS = [
  "WorkerAgentWrapper",
  "StepRunnerFunction",
  "SupervisorAgent",
  "WorkflowTimeoutWatchdogFunction",
];
// Mirrors _ORG_RESERVATION_ATTRIBUTES + _ORG_ROW_ATTRIBUTES in
// arbiter/governance/hierarchy.py.
const ALLOWED_ATTRIBUTES = [
  "enforcementEffectiveAt",
  "enforcementMode",
  "itemType",
  "orgId",
  "reservedOrgId",
];

function mockTable(
  scope: cdk.Stack,
  id: string,
  tableName: string,
  pk: string,
): dynamodb.Table {
  return new dynamodb.Table(scope, id, {
    tableName,
    partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
}

function synth(withOrganisationTable: boolean): Template {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackOrgMode", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test",
  });
  const agentConfigTable = mockTable(
    backendStack,
    "AgentConfigTable",
    "citadel-agents-test",
    "agentId",
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test",
  });
  const workflowsTable = mockTable(
    backendStack,
    "WorkflowsTable",
    "citadel-workflows-test",
    "workflowId",
  );
  const executionsTable = mockTable(
    backendStack,
    "ExecutionsTable",
    "citadel-executions-test",
    "executionId",
  );
  const executionSpecificationsTable = mockTable(
    backendStack,
    "ExecutionSpecificationsTable",
    "citadel-execution-specifications-test",
    "specId",
  );
  const fanoutFunction = new lambda.Function(backendStack, "FanoutFunction", {
    runtime: lambda.Runtime.NODEJS_26_X,
    handler: "workflow-progress-fanout.handler",
    code: lambda.Code.fromAsset("dist/lambda"),
    timeout: cdk.Duration.seconds(30),
  });
  const appSyncApi = new appsync.GraphqlApi(backendStack, "MockApi", {
    name: "mock-api",
    schema: appsync.SchemaFile.fromAsset(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
    ),
  });
  const organisationTable = withOrganisationTable
    ? dynamodb.Table.fromTableName(
        backendStack,
        "OrganisationTable",
        ORG_TABLE_NAME,
      )
    : undefined;

  const stack = new ArbiterStack(app, "TestArbiterStackOrgMode", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    agentEventBus,
    agentConfigTable,
    codeBucket,
    workflowsTable,
    executionsTable,
    fanoutFunction,
    appSyncEndpoint: appSyncApi.graphqlUrl,
    executionSpecificationsTable,
    organisationTable,
  });
  return Template.fromStack(stack);
}

interface CfnPolicy {
  Properties: {
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
  };
}

interface CfnFunction {
  Properties?: {
    Role?: { Ref?: string; "Fn::GetAtt"?: [string, string] };
    Environment?: { Variables?: Record<string, string> };
  };
}

interface Statement {
  Effect?: string;
  Action?: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

type FunctionProps = NonNullable<CfnFunction["Properties"]>;

function functionResource(
  template: Template,
  prefix: string,
): { id: string; props: FunctionProps } {
  const fns = template.findResources("AWS::Lambda::Function");
  const match = Object.entries(fns).find(([id]) => id.startsWith(prefix));
  if (!match) throw new Error(`no function with logical id prefix ${prefix}`);
  return { id: match[0], props: (match[1] as CfnFunction).Properties ?? {} };
}

function roleLogicalId(props: FunctionProps): string {
  const role = props.Role;
  const id = role?.Ref ?? role?.["Fn::GetAtt"]?.[0];
  if (!id) throw new Error("function has no role reference");
  return id;
}

function policiesOf(template: Template): CfnPolicy[] {
  return Object.values(
    template.findResources("AWS::IAM::Policy"),
  ) as unknown as CfnPolicy[];
}

function statementsFor(template: Template, prefix: string): Statement[] {
  const { props } = functionResource(template, prefix);
  const role = roleLogicalId(props);
  const out: Statement[] = [];
  for (const policy of policiesOf(template)) {
    const p = policy.Properties;
    if (!p.Roles?.some((r) => r.Ref === role)) continue;
    out.push(...(p.PolicyDocument?.Statement ?? []));
  }
  return out;
}

const actionsOf = (s: Statement): string[] =>
  Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : [];

const targetsOrgTable = (s: Statement): boolean =>
  JSON.stringify(s.Resource ?? "").includes(`table/${ORG_TABLE_NAME}`);

describe("ArbiterStack: per-organisation enforcement mode read access", () => {
  describe("with the organisation table wired", () => {
    let template: Template;
    beforeAll(() => {
      template = synth(true);
    });

    test.each(GOVERNED_FUNCTIONS)(
      "%s carries ORGANIZATIONS_TABLE",
      (prefix) => {
        const { props } = functionResource(template, prefix);
        expect(props.Environment?.Variables?.ORGANIZATIONS_TABLE).toBe(
          ORG_TABLE_NAME,
        );
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s has exactly one statement on the organisation table: GetItem only",
      (prefix) => {
        const onOrgTable = statementsFor(template, prefix).filter(
          targetsOrgTable,
        );
        expect(onOrgTable).toHaveLength(1);
        expect(onOrgTable[0].Effect).toBe("Allow");
        expect(actionsOf(onOrgTable[0])).toEqual(["dynamodb:GetItem"]);
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s grant targets the table ARN only (no index, no wildcard)",
      (prefix) => {
        const [stmt] = statementsFor(template, prefix).filter(targetsOrgTable);
        const resource = JSON.stringify(stmt.Resource);
        expect(resource).not.toContain("/index/");
        expect(resource).not.toContain("*");
        expect(Array.isArray(stmt.Resource)).toBe(false);
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s grant is restricted to the projected attributes, never externalId",
      (prefix) => {
        const [stmt] = statementsFor(template, prefix).filter(targetsOrgTable);
        const condition = stmt.Condition ?? {};
        const attributes = condition["ForAllValues:StringEquals"]?.[
          "dynamodb:Attributes"
        ] as string[];
        expect([...attributes].sort()).toEqual(ALLOWED_ATTRIBUTES);
        expect(attributes).not.toContain("externalId");
        expect(JSON.stringify(stmt)).not.toContain("externalId");
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s grant makes a ProjectionExpression mandatory",
      (prefix) => {
        const [stmt] = statementsFor(template, prefix).filter(targetsOrgTable);
        const condition = stmt.Condition ?? {};
        // ForAllValues is vacuously true for a request naming no attributes;
        // the Null test rejects that request.
        expect(condition.Null).toEqual({ "dynamodb:Attributes": "false" });
        expect(condition.StringEqualsIfExists).toEqual({
          "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
        });
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s has no scan, query, batch or write action on the organisation table",
      (prefix) => {
        const actions = statementsFor(template, prefix)
          .filter(targetsOrgTable)
          .flatMap(actionsOf);
        for (const forbidden of [
          "dynamodb:Scan",
          "dynamodb:Query",
          "dynamodb:BatchGetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:*",
        ]) {
          expect(actions).not.toContain(forbidden);
        }
      },
    );

    test("the organisation table is not granted to any other arbiter function's role", () => {
      const grantedRoles = new Set<string>();
      for (const policy of policiesOf(template)) {
        const p = policy.Properties;
        const hits = (p.PolicyDocument?.Statement ?? []).some(targetsOrgTable);
        if (hits) {
          for (const r of p.Roles ?? []) {
            if (r.Ref) grantedRoles.add(r.Ref);
          }
        }
      }
      // The fabricator's design-assessment gate reads the organisation's
      // override too (CIT-681); it is checked in
      // arbiter-stack-fabricator-governance-mode.test.ts.
      const expected = new Set(
        [...GOVERNED_FUNCTIONS, "FabricatorAgent"].map((prefix) =>
          roleLogicalId(functionResource(template, prefix).props),
        ),
      );
      expect(grantedRoles).toEqual(expected);
    });
  });

  describe("without the organisation table (test paths)", () => {
    let template: Template;
    beforeAll(() => {
      template = synth(false);
    });

    test.each(GOVERNED_FUNCTIONS)(
      "%s carries no ORGANIZATIONS_TABLE",
      (prefix) => {
        const { props } = functionResource(template, prefix);
        expect(
          props.Environment?.Variables?.ORGANIZATIONS_TABLE,
        ).toBeUndefined();
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s has no statement on the organisation table",
      (prefix) => {
        expect(
          statementsFor(template, prefix).filter(targetsOrgTable),
        ).toHaveLength(0);
      },
    );
  });

  describe("deployment enforcement mode source (ENVIRONMENT + SSM read)", () => {
    const ENFORCE_ARN =
      "arn:aws:ssm:us-east-1:123456789012:parameter/citadel/governance/enforce/test";
    const EFFECTIVE_AT_ARN =
      "arn:aws:ssm:us-east-1:123456789012:parameter/citadel/governance/effective_at/test";
    let template: Template;
    beforeAll(() => {
      template = synth(true);
    });

    // The shared mode source: enforce and effective_at. The release gate's own
    // mode parameter (CIT-734, /citadel/governance/release-gate/) is a separate
    // grant on two roles only, pinned by arbiter-stack-release-gate-mode.test.ts. The same goes for the step runner's authority gate
    // (CIT-817, /citadel/governance/dispatch-authority/), pinned by
    // arbiter-stack-dispatch-authority-mode.test.ts.
    const onGovernanceParameters = (s: Statement): boolean => {
      const resource = JSON.stringify(s.Resource ?? "");
      return (
        resource.includes("/citadel/governance/") &&
        !resource.includes("/citadel/governance/release-gate/") &&
        !resource.includes("/citadel/governance/dispatch-authority/")
      );
    };
    const resourcesOf = (s: Statement): string[] =>
      Array.isArray(s.Resource)
        ? (s.Resource as string[])
        : [String(s.Resource)];

    test.each(GOVERNED_FUNCTIONS)("%s carries ENVIRONMENT", (prefix) => {
      const { props } = functionResource(template, prefix);
      expect(props.Environment?.Variables?.ENVIRONMENT).toBe("test");
    });

    test.each(GOVERNED_FUNCTIONS)(
      "%s has exactly one statement on the governance parameters: GetParameter only",
      (prefix) => {
        const onParameters = statementsFor(template, prefix).filter(
          onGovernanceParameters,
        );
        expect(onParameters).toHaveLength(1);
        expect(onParameters[0].Effect).toBe("Allow");
        expect(actionsOf(onParameters[0])).toEqual(["ssm:GetParameter"]);
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s reads exactly the enforce and effective_at parameters of its environment",
      (prefix) => {
        const [stmt] = statementsFor(template, prefix).filter(
          onGovernanceParameters,
        );
        expect(resourcesOf(stmt).sort()).toEqual(
          [EFFECTIVE_AT_ARN, ENFORCE_ARN].sort(),
        );
        expect(JSON.stringify(stmt.Resource)).not.toContain("*");
      },
    );

    test.each(GOVERNED_FUNCTIONS)(
      "%s has no SSM write, history or path-read action on the governance parameters",
      (prefix) => {
        const actions = statementsFor(template, prefix)
          .filter(onGovernanceParameters)
          .flatMap(actionsOf);
        for (const forbidden of [
          "ssm:PutParameter",
          "ssm:DeleteParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath",
          "ssm:GetParameterHistory",
          "ssm:*",
        ]) {
          expect(actions).not.toContain(forbidden);
        }
      },
    );

    test("the watchdog's mode source matches the step runner's, statement for statement", () => {
      const watchdog = statementsFor(
        template,
        "WorkflowTimeoutWatchdogFunction",
      ).filter(onGovernanceParameters);
      const stepRunner = statementsFor(template, "StepRunnerFunction").filter(
        onGovernanceParameters,
      );
      expect(watchdog).toEqual(stepRunner);
    });
  });

  test("the reader projects exactly the attributes the grant allows", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../arbiter/governance/hierarchy.py"),
      "utf8",
    );
    const tuple = (name: string): string[] => {
      const m = source.match(new RegExp(`${name} = \\(([^)]*)\\)`));
      if (!m) throw new Error(`${name} not found in hierarchy.py`);
      return [...m[1].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]);
    };
    const projected = new Set([
      ...tuple("_ORG_RESERVATION_ATTRIBUTES"),
      ...tuple("_ORG_ROW_ATTRIBUTES"),
    ]);
    expect([...projected].sort()).toEqual(ALLOWED_ATTRIBUTES);
  });
});
