/**
 * CIT-863: the workflow start pre-flight reads each node's agent row and the
 * governance mode. ExecutionResolverFunction (startExecution) and
 * AppInvokeHandler (per-app invoke) get exactly three read grants for it:
 * BatchGetItem on the agents table limited to the attributes it projects,
 * GetItem on the organisation table, and ssm:GetParameter on the two
 * governance parameters. Nothing is written and no wildcard is added.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

const EXTRA_ASSET_DIRS = [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
];
for (const dir of EXTRA_ASSET_DIRS) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import {
  AGENT_PREFLIGHT_KEY_ATTRIBUTE,
  AGENT_PREFLIGHT_READ_ATTRIBUTES,
} from "../src/lambda/utils/workflow-agent-preflight-fields";

jest.setTimeout(120000);

interface IamStatement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
}

type Resources = Record<
  string,
  {
    Type: string;
    Properties?: {
      Handler?: string;
      Environment?: { Variables?: Record<string, unknown> };
      PolicyDocument?: { Statement?: IamStatement[] };
    };
  }
>;

const actionsOf = (s: IamStatement): string[] =>
  ([] as string[]).concat(s.Action);

describe("workflow start pre-flight grants (CIT-863)", () => {
  let resources: Resources;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "WorkflowAgentPreflightStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources as Resources;
  });

  function variables(handler: string): Record<string, unknown> {
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
    );
    if (!fn) throw new Error(`no function with handler ${handler}`);
    return fn.Properties?.Environment?.Variables ?? {};
  }

  function statementsOf(rolePrefix: string): IamStatement[] {
    const key = Object.keys(resources).find(
      (k) =>
        resources[k].Type === "AWS::IAM::Policy" &&
        k.startsWith(`${rolePrefix}ServiceRoleDefaultPolicy`),
    );
    if (!key) throw new Error(`no policy for ${rolePrefix}`);
    return resources[key].Properties?.PolicyDocument?.Statement ?? [];
  }

  const cases: Array<[string, string, string]> = [
    [
      "ExecutionResolverFunction",
      "execution-resolver.handler",
      "startExecution",
    ],
    ["AppInvokeHandler", "app-invoke-handler.handler", "app invoke"],
  ];

  describe.each(cases)("%s", (rolePrefix, handler) => {
    test("has the agents and organisation table names and the environment key", () => {
      const vars = variables(handler);
      expect(vars.AGENT_CONFIG_TABLE).toBeDefined();
      expect(vars.ORGANIZATIONS_TABLE).toBeDefined();
      expect(vars.ENVIRONMENT).toBe("test");
    });

    test("may BatchGetItem the agents table only for the projected attributes, with a projection required", () => {
      const batch = statementsOf(rolePrefix).filter(
        (s) =>
          JSON.stringify(s.Resource).includes("AgentConfigTable") &&
          actionsOf(s).includes("dynamodb:BatchGetItem"),
      );
      expect(batch).toHaveLength(1);
      expect(actionsOf(batch[0])).toEqual(["dynamodb:BatchGetItem"]);
      const cond = batch[0].Condition ?? {};
      expect(
        (
          cond["ForAllValues:StringEquals"]["dynamodb:Attributes"] as string[]
        ).sort(),
      ).toEqual(
        [
          AGENT_PREFLIGHT_KEY_ATTRIBUTE,
          ...AGENT_PREFLIGHT_READ_ATTRIBUTES,
        ].sort(),
      );
      // The thin pointer a seeded agent's name-keyed row holds is read, so
      // the start pre-flight can follow it as the worker does.
      expect(cond["ForAllValues:StringEquals"]["dynamodb:Attributes"]).toEqual(
        expect.arrayContaining(["_canonicalRecordId", "codeKey", "codeSha256"]),
      );
      expect(cond.Null).toEqual({ "dynamodb:Attributes": "false" });
      expect(cond.StringEqualsIfExists).toEqual({
        "dynamodb:Select": "SPECIFIC_ATTRIBUTES",
      });
      expect(JSON.stringify(batch[0].Resource)).not.toContain('"*"');
    });

    test("may GetItem the organisation table and read the two governance parameters", () => {
      const statements = statementsOf(rolePrefix);
      const orgRead = statements.filter(
        (s) =>
          JSON.stringify(s.Resource).includes("OrganisationTable") &&
          actionsOf(s).includes("dynamodb:GetItem"),
      );
      expect(orgRead.length).toBeGreaterThan(0);

      const ssm = statements.filter((s) =>
        actionsOf(s).includes("ssm:GetParameter"),
      );
      const arns = JSON.stringify(ssm.map((s) => s.Resource));
      expect(arns).toContain("parameter/citadel/governance/enforce/test");
      expect(arns).toContain("parameter/citadel/governance/effective_at/test");
    });

    test("gains no write action on the agents table", () => {
      const writes = statementsOf(rolePrefix).filter(
        (s) =>
          JSON.stringify(s.Resource).includes("AgentConfigTable") &&
          actionsOf(s).some((a) =>
            /Put|Update|Delete|BatchWrite|Scan|Query/.test(a),
          ),
      );
      expect(writes).toEqual([]);
    });
  });
});
