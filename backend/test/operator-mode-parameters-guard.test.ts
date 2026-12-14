/**
 * operator-mode-parameters-guard.test.ts — CIT-558.
 *
 * An enforcement mode an operator flips with `aws ssm put-parameter` or
 * `setGovernanceMode` must never be an AWS::SSM::Parameter in a template.
 * CloudFormation reapplies a managed parameter's full property set (Value
 * included) whenever any property changes, and the GitSha tag changes on every
 * commit, so a routine deploy would revert the operator's `strict`. Each such
 * parameter is a create-only seed instead (lib/create-only-ssm-seed.ts).
 *
 * The guard synthesises both stacks that own a mode parameter and checks that
 * no template holds one as a managed parameter and that each is seeded exactly
 * once. A bite-proof case shows the check flags a managed parameter.
 */
import * as cdk from "aws-cdk-lib";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

for (const dir of [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";

jest.setTimeout(60000);

/** Operator-owned mode parameters: the name prefix, one per `<prefix>/<env>`. */
const OPERATOR_OWNED_PREFIXES = [
  "/citadel/authz/role-gate/",
  "/citadel/authz/live-membership/",
  "/citadel/governance/enforce/",
  "/citadel/governance/effective_at/",
  "/citadel/governance/release-gate/",
  "/citadel/governance/separation-of-duties/",
  "/citadel/governance/dispatch-authority/",
];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function managedOperatorParameters(template: Template): string[] {
  return Object.values(
    template.findResources("AWS::SSM::Parameter") as Record<string, Json>,
  )
    .map((r) => String(r.Properties?.Name ?? ""))
    .filter((name) => OPERATOR_OWNED_PREFIXES.some((p) => name.startsWith(p)));
}

function seededNames(template: Template): string[] {
  return Object.values(
    template.findResources("Custom::AWS") as Record<string, Json>,
  ).flatMap((r) => {
    const create = JSON.parse(String(r.Properties?.Create ?? "{}"));
    const name = create?.parameters?.Name;
    return typeof name === "string" ? [name] : [];
  });
}

let backend: Template;
let governance: Template;

beforeAll(() => {
  backend = Template.fromStack(
    new BackendStack(new cdk.App(), "OperatorModeGuardBackend", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    }),
  );
  governance = Template.fromStack(
    buildGovernanceStack({ environment: "test" }).stack,
  );
});

describe("operator-owned mode parameters are not template parameters", () => {
  test("the backend stack holds none as an AWS::SSM::Parameter", () => {
    expect(managedOperatorParameters(backend)).toEqual([]);
  });

  test("the governance stack holds none as an AWS::SSM::Parameter", () => {
    expect(managedOperatorParameters(governance)).toEqual([]);
  });

  test.each(OPERATOR_OWNED_PREFIXES)(
    "%s<env> is seeded by exactly one create-only custom resource",
    (prefix) => {
      const seeded = [...seededNames(backend), ...seededNames(governance)];
      expect(seeded.filter((n) => n === `${prefix}test`)).toHaveLength(1);
    },
  );

  test("bite-proof: a managed parameter under an operator-owned prefix is flagged", () => {
    const stack = new cdk.Stack(new cdk.App(), "Offender");
    new ssm.StringParameter(stack, "Offending", {
      parameterName: "/citadel/governance/enforce/test",
      stringValue: "permissive",
    });
    expect(managedOperatorParameters(Template.fromStack(stack))).toEqual([
      "/citadel/governance/enforce/test",
    ]);
  });
});
