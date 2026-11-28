/**
 * Cross-account sts:AssumeRole grants must require an ExternalId at the IAM
 * layer, defence-in-depth behind the runtime validation in trust-path.ts /
 * agent-discovery.ts / agent-import-resolver.ts.
 *
 * Asserts, on the synthesized BackendStack:
 *  - AgentConfigResolver and AgentMessageHandler each carry an
 *    `arn:aws:iam::*:role/*` sts:AssumeRole statement with
 *    `Null: { "sts:ExternalId": "false" }` (an assume without an ExternalId is
 *    denied by IAM).
 *  - The in-account prefixed assume grants (citadel-int-*, citadel-ds-*) carry
 *    NO Condition: those roles are Citadel-owned, same-account, and are assumed
 *    without an ExternalId by PolicyManager.
 *  - No other unprefixed role/* assume statement exists without the condition.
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
const WILDCARD_ROLE_ARN = "arn:aws:iam::*:role/*";

interface CfnStatement {
  Effect?: string;
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, unknown>;
}

interface CfnResource {
  Type: string;
  Properties?: {
    Handler?: string;
    Role?: { "Fn::GetAtt"?: [string, string] };
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: CfnStatement[] };
  };
}

function actionsOf(stmt: CfnStatement): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

describe("BackendStack — cross-account sts:AssumeRole requires ExternalId", () => {
  let resources: Record<string, CfnResource>;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStackAssumeExtId", {
      environment: "test",
      env: { account: ACCOUNT, region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources as Record<
      string,
      CfnResource
    >;
  });

  /** sts:AssumeRole statements attached to the role of the given handler. */
  function assumeStatementsFor(handler: string): CfnStatement[] {
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
    );
    expect(fn).toBeDefined();
    const roleLogicalId = fn!.Properties?.Role?.["Fn::GetAtt"]?.[0];
    expect(roleLogicalId).toBeDefined();

    const statements: CfnStatement[] = [];
    for (const r of Object.values(resources)) {
      if (r.Type !== "AWS::IAM::Policy") continue;
      if (!r.Properties?.Roles?.some((role) => role.Ref === roleLogicalId)) {
        continue;
      }
      for (const stmt of r.Properties.PolicyDocument?.Statement ?? []) {
        if (actionsOf(stmt).includes("sts:AssumeRole")) statements.push(stmt);
      }
    }
    return statements;
  }

  describe.each([
    ["AgentConfigResolver", "agent-config-resolver.handler"],
    ["AgentMessageHandler", "agent-message-handler.handler"],
  ])("%s", (_name, handler) => {
    test("has an arn:aws:iam::*:role/* AssumeRole statement carrying Null sts:ExternalId=false", () => {
      const wildcard = assumeStatementsFor(handler).filter(
        (s) => s.Resource === WILDCARD_ROLE_ARN,
      );
      expect(wildcard).toHaveLength(1);
      expect(wildcard[0].Effect).toBe("Allow");
      expect(wildcard[0].Condition).toEqual({
        Null: { "sts:ExternalId": "false" },
      });
    });

    test("has no unconditioned AssumeRole statement on a wildcard-account role", () => {
      const unconditioned = assumeStatementsFor(handler).filter(
        (s) => JSON.stringify(s.Resource).includes("iam::*:") && !s.Condition,
      );
      expect(unconditioned).toEqual([]);
    });
  });

  describe.each([
    [
      "IntegrationResolver",
      "integration-resolver.handler",
      `arn:aws:iam::${ACCOUNT}:role/citadel-int-*`,
    ],
    [
      "DataStoreResolver",
      "datastore-resolver.handler",
      `arn:aws:iam::${ACCOUNT}:role/citadel-ds-*`,
    ],
  ])("%s prefixed in-account grant", (_name, handler, resource) => {
    test("stays unconditioned (no ExternalId requirement)", () => {
      const prefixed = assumeStatementsFor(handler).filter(
        (s) => s.Resource === resource,
      );
      expect(prefixed).toHaveLength(1);
      expect(prefixed[0].Condition).toBeUndefined();
    });
  });
});
