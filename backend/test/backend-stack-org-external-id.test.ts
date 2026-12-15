/**
 * Organisation-minted STS external id wiring in BackendStack:
 *   - Query.organizationExternalId and Organization.externalId are resolved by
 *     the organisation resolver, and both are admin-only in the schema;
 *   - the hops that read the id (datastore resolver, agent message handler)
 *     get ORGANIZATIONS_TABLE and a READ-ONLY grant on the organisations table
 *     (only the organisation resolver writes it);
 *   - EXTERNAL_ID_LEGACY_CUTOFF is unset by default (legacy ids refused) and
 *     comes from the `externalIdLegacyCutoff` context when given, as an
 *     opt-in grace period (validated at synth).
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

function synth(context?: Record<string, string>): Template {
  const app = new cdk.App({ context });
  const stack = new BackendStack(app, "TestBackendStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  return Template.fromStack(stack);
}

type Fn = {
  Properties: {
    Handler?: string;
    Environment?: { Variables?: Record<string, unknown> };
  };
};

function lambdaEnv(template: Template, handler: string) {
  const fns = Object.values(
    template.findResources("AWS::Lambda::Function"),
  ) as Fn[];
  const fn = fns.find((f) => f.Properties.Handler === handler);
  expect(fn).toBeDefined();
  return fn!.Properties.Environment?.Variables ?? {};
}

describe("BackendStack: organisation external id", () => {
  let template: Template;
  beforeAll(() => {
    template = synth();
  });

  test("organizationExternalId query and Organization.externalId field are resolved", () => {
    template.hasResourceProperties("AWS::AppSync::Resolver", {
      TypeName: "Query",
      FieldName: "organizationExternalId",
    });
    template.hasResourceProperties("AWS::AppSync::Resolver", {
      TypeName: "Organization",
      FieldName: "externalId",
    });
  });

  test("both schema fields are restricted to the admin group", () => {
    const schema = fs.readFileSync(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
      "utf-8",
    );
    expect(schema).toMatch(
      /organizationExternalId\(orgId: String!\): String\s+@aws_cognito_user_pools\(cognito_groups: \["admin"\]\)/,
    );
    expect(schema).toMatch(
      /externalId: String @aws_cognito_user_pools\(cognito_groups: \["admin"\]\)/,
    );
  });

  test.each(["datastore-resolver.handler", "agent-message-handler.handler"])(
    "%s reads the organisations table (env wired)",
    (handler) => {
      const env = lambdaEnv(template, handler);
      expect(env.ORGANIZATIONS_TABLE).toBeDefined();
    },
  );

  test("hops that read the id have no write access to the organisations table", () => {
    const policies = Object.values(
      template.findResources("AWS::IAM::Policy"),
    ) as Array<{
      Properties: {
        PolicyName?: string;
        PolicyDocument: {
          Statement: Array<{ Action: string | string[]; Resource: unknown }>;
        };
      };
    }>;
    const policyFor = (prefix: string) =>
      policies.filter((p) =>
        (p.Properties.PolicyName ?? "").startsWith(prefix),
      );
    for (const prefix of [
      "DataStoreResolverFunctionServiceRoleDefaultPolicy",
      "AgentMessageHandlerFunctionServiceRoleDefaultPolicy",
    ]) {
      const found = policyFor(prefix);
      expect(found.length).toBeGreaterThan(0);
      const orgStatements = found
        .flatMap((p) => p.Properties.PolicyDocument.Statement)
        .filter((st) =>
          JSON.stringify(st.Resource ?? "").includes("OrganisationTable"),
        );
      expect(orgStatements.length).toBeGreaterThan(0);
      const actions = orgStatements.flatMap((st) =>
        Array.isArray(st.Action) ? st.Action : [st.Action],
      );
      expect(actions).toContain("dynamodb:GetItem");
      expect(actions).not.toContain("dynamodb:PutItem");
      expect(actions).not.toContain("dynamodb:DeleteItem");
    }
  });

  test("the legacy cutoff is unset by default (legacy ids are refused)", () => {
    for (const handler of [
      "datastore-resolver.handler",
      "agent-message-handler.handler",
      "agent-config-resolver.handler",
    ]) {
      expect(lambdaEnv(template, handler).EXTERNAL_ID_LEGACY_CUTOFF).toBe(
        undefined,
      );
    }
  });

  test("the legacy cutoff context reaches every hop that honours a legacy id", () => {
    const t = synth({ externalIdLegacyCutoff: "2027-03-01T00:00:00Z" });
    for (const handler of [
      "datastore-resolver.handler",
      "agent-message-handler.handler",
      "agent-config-resolver.handler",
    ]) {
      expect(lambdaEnv(t, handler).EXTERNAL_ID_LEGACY_CUTOFF).toBe(
        "2027-03-01T00:00:00Z",
      );
    }
  });

  test("an unparseable cutoff fails the synth", () => {
    expect(() => synth({ externalIdLegacyCutoff: "next tuesday" })).toThrow(
      /externalIdLegacyCutoff/,
    );
  });
});
