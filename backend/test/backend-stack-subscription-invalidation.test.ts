/**
 * Subscription-invalidation CDK wiring on the BackendStack (CIT-463): the two
 * Lambdas that change or sweep a user's membership call the IAM-only
 * invalidateUserSubscriptions mutation, so each needs the AppSync endpoint and
 * a field-scoped appsync:GraphQL grant, nothing broader.
 *
 * In-process synth, same pattern as backend-stack-live-membership.test.ts.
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
import { USER_SUB_INVALIDATION_FIELDS } from "../src/utils/subscription-invalidation";

jest.setTimeout(60000);

jest.setTimeout(60000);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let resources: Record<string, { Type: string; Properties?: Json }>;

beforeAll(() => {
  const app = new cdk.App();
  const stack = new BackendStack(app, "SubscriptionInvalidationStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  resources = Template.fromStack(stack).toJSON().Resources;
});

function functionByHandler(handler: string): {
  logicalId: string;
  props: Json;
} {
  const hit = Object.entries(resources).find(
    ([, r]) =>
      r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
  );
  if (!hit) throw new Error(`no function with handler ${handler}`);
  return { logicalId: hit[0], props: hit[1].Properties as Json };
}

function roleStatements(fn: { props: Json }): Json[] {
  const roleRef = fn.props.Role["Fn::GetAtt"][0] as string;
  const out: Json[] = [];
  for (const r of Object.values(resources)) {
    if (r.Type !== "AWS::IAM::Policy") continue;
    const roles = (r.Properties?.Roles ?? []) as Array<{ Ref?: string }>;
    if (!roles.some((x) => x.Ref === roleRef)) continue;
    out.push(...(r.Properties?.PolicyDocument.Statement as Json[]));
  }
  return out;
}

function actionsOf(stmt: Json): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

describe.each([
  ["user-management resolver", "user-management-resolver.handler"],
  ["organization resolver", "organization-resolver.handler"],
])("%s — invalidateUserSubscriptions wiring (CIT-463)", (_label, handler) => {
  test("is given the AppSync endpoint", () => {
    const env = functionByHandler(handler).props.Environment.Variables;
    expect(env.APPSYNC_ENDPOINT).toBeDefined();
  });

  test("holds appsync:GraphQL on the single invalidateUserSubscriptions field only", () => {
    const grants = roleStatements(functionByHandler(handler)).filter((s) =>
      actionsOf(s).includes("appsync:GraphQL"),
    );
    expect(grants).toHaveLength(1);
    expect(actionsOf(grants[0])).toEqual(["appsync:GraphQL"]);
    const resource = JSON.stringify(grants[0].Resource);
    expect(resource).toContain(
      "/types/Mutation/fields/invalidateUserSubscriptions",
    );
    expect(resource).not.toContain('"*"');
    expect(Array.isArray(grants[0].Resource)).toBe(false);
  });
});

describe("BackendStack — subscription fields that register the userSub invalidation filter", () => {
  test("are exactly its group of the shared list, so invalidateUserSubscriptions reaches each", () => {
    const fields = Object.values(resources)
      .filter(
        (r) =>
          r.Type === "AWS::AppSync::Resolver" &&
          r.Properties?.TypeName === "Subscription" &&
          String(r.Properties.ResponseMappingTemplate).includes(
            "$extensions.setSubscriptionInvalidationFilter(",
          ),
      )
      .map((r) => r.Properties?.FieldName as string)
      .sort();
    expect(fields).toEqual([...USER_SUB_INVALIDATION_FIELDS.backend].sort());
  });
});
