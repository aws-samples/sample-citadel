/**
 * CIT-218: BackendStack's side of the per-import invoke roles.
 *
 *  - The import permissions boundary exists, allows only the three invoke
 *    actions in this account, denies platform-tagged resources, and is named
 *    the way the Lambdas expect (`citadel-boundary-imp-<env>`).
 *  - The agent message handler may assume `citadel-imp-*` roles of this
 *    account (and no other in-account role without the external-id rule) and
 *    holds no IAM action.
 *  - The agent configuration resolver may delete `citadel-imp-*` roles, and
 *    nothing else of IAM that writes.
 *  - The stack hands the handler's role ARN to the registry stack, which names
 *    it in the trust policy of every minted role.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as path from "path";
import * as fs from "fs";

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

const ACCOUNT = "123456789012";

interface CfnStatement {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
  Condition?: unknown;
}
interface CfnResource {
  Type: string;
  Properties?: {
    Handler?: string;
    ManagedPolicyName?: string;
    PolicyDocument?: { Statement?: CfnStatement[] };
    Role?: { "Fn::GetAtt"?: [string, string] };
    Roles?: Array<{ Ref?: string }>;
  };
}

const actionsOf = (s: CfnStatement): string[] =>
  Array.isArray(s.Action) ? s.Action : [s.Action];
const resourcesOf = (s: CfnStatement): string[] => {
  const r = s.Resource;
  return (Array.isArray(r) ? r : [r]).filter(
    (x): x is string => typeof x === "string",
  );
};

describe("BackendStack — per-import invoke roles (CIT-218)", () => {
  let resources: Record<string, CfnResource>;
  let stack: BackendStack;

  beforeAll(() => {
    const app = new cdk.App();
    stack = new BackendStack(app, "TestBackendStackImportRoles", {
      environment: "test",
      env: { account: ACCOUNT, region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources as Record<
      string,
      CfnResource
    >;
  });

  function statementsOf(handler: string): CfnStatement[] {
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
    );
    expect(fn).toBeDefined();
    const roleId = fn!.Properties?.Role?.["Fn::GetAtt"]?.[0];
    return Object.values(resources)
      .filter(
        (r) =>
          r.Type === "AWS::IAM::Policy" &&
          r.Properties?.Roles?.some((role) => role.Ref === roleId),
      )
      .flatMap((r) => r.Properties?.PolicyDocument?.Statement ?? []);
  }

  describe("the import boundary policy", () => {
    function boundary(): CfnStatement[] {
      const policy = Object.values(resources).find(
        (r) =>
          r.Type === "AWS::IAM::ManagedPolicy" &&
          r.Properties?.ManagedPolicyName === "citadel-boundary-imp-test",
      );
      expect(policy).toBeDefined();
      return (
        (policy!.Properties?.PolicyDocument as { Statement: CfnStatement[] })
          .Statement ?? []
      );
    }

    test("allows exactly the three invoke actions, each in this account only", () => {
      const allows = boundary().filter((s) => s.Effect === "Allow");
      expect(allows.flatMap(actionsOf).sort()).toEqual([
        "bedrock-agentcore:InvokeAgentRuntime",
        "bedrock:InvokeAgent",
        "lambda:InvokeFunction",
      ]);
      for (const s of allows) {
        for (const r of resourcesOf(s)) {
          expect(r.split(":")[4]).toBe(ACCOUNT);
        }
      }
    });

    test("denies those invokes on Project=Citadel resources, every sts action and the control planes", () => {
      const denies = boundary().filter((s) => s.Effect === "Deny");
      const platform = denies.find((s) =>
        actionsOf(s).includes("lambda:InvokeFunction"),
      );
      expect(platform?.Condition).toEqual({
        StringEquals: { "aws:ResourceTag/Project": "Citadel" },
      });
      expect(denies.flatMap(actionsOf)).toEqual(
        expect.arrayContaining(["sts:*", "iam:*"]),
      );
    });

    test("is a boundary only: attached to no role, so it grants nothing", () => {
      const policy = Object.entries(resources).find(
        ([, r]) =>
          r.Type === "AWS::IAM::ManagedPolicy" &&
          r.Properties?.ManagedPolicyName === "citadel-boundary-imp-test",
      )!;
      const attachedTo = Object.values(resources).filter(
        (r) =>
          r.Type === "AWS::IAM::Role" &&
          JSON.stringify(r.Properties).includes(`"Ref":"${policy[0]}"`),
      );
      expect(attachedTo).toHaveLength(0);
    });
  });

  describe("the agent message handler", () => {
    test("may assume citadel-imp-* roles of this account, and only those without the external-id rule", () => {
      const statements = statementsOf("agent-message-handler.handler");
      const assumes = statements.filter(
        (s) => s.Effect === "Allow" && actionsOf(s).includes("sts:AssumeRole"),
      );
      const inAccount = assumes.filter((s) => !s.Condition);
      expect(inAccount.flatMap(resourcesOf)).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
      ]);
      const crossAccount = assumes.filter((s) => s.Condition);
      expect(crossAccount.flatMap(resourcesOf)).toEqual([
        "arn:aws:iam::*:role/*",
      ]);
      expect(crossAccount[0].Condition).toEqual({
        Null: { "sts:ExternalId": "false" },
      });
    });

    test("holds no IAM action: it assumes roles and cannot mint or change one", () => {
      const iamActions = statementsOf("agent-message-handler.handler")
        .flatMap(actionsOf)
        .filter((a) => a.startsWith("iam:"));
      expect(iamActions).toEqual([]);
    });

    test("exposes its role ARN for the registry stack's trust policy", () => {
      expect(stack.agentMessageHandlerRoleArn).toBeDefined();
      const arn = stack.resolve(stack.agentMessageHandlerRoleArn) as {
        "Fn::GetAtt"?: [string, string];
      };
      const fn = Object.values(resources).find(
        (r) =>
          r.Type === "AWS::Lambda::Function" &&
          r.Properties?.Handler === "agent-message-handler.handler",
      )!;
      expect(arn["Fn::GetAtt"]).toEqual([
        fn.Properties!.Role!["Fn::GetAtt"]![0],
        "Arn",
      ]);
    });
  });

  describe("the agent configuration resolver", () => {
    test("deletes citadel-imp-* roles and holds no other IAM write", () => {
      const statements = statementsOf("agent-config-resolver.handler");
      const writes = statements.filter(
        (s) =>
          s.Effect === "Allow" &&
          actionsOf(s).some(
            (a) => a.startsWith("iam:") && !/^iam:(Get|List)[A-Za-z]*$/.test(a),
          ),
      );
      expect(writes).toHaveLength(1);
      expect(actionsOf(writes[0]).sort()).toEqual([
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
      ]);
      expect(resourcesOf(writes[0])).toEqual([
        `arn:aws:iam::${ACCOUNT}:role/citadel-imp-*`,
      ]);
    });

    test("cannot assume a citadel-imp-* role", () => {
      const assumes = statementsOf("agent-config-resolver.handler").filter(
        (s) =>
          actionsOf(s).includes("sts:AssumeRole") &&
          resourcesOf(s).some((r) => r.includes("citadel-imp-")),
      );
      expect(assumes).toEqual([]);
    });
  });
});
