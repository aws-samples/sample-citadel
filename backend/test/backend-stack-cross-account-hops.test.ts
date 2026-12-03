/**
 * Organisation trust policy wiring in BackendStack:
 *   - every hop whose Lambda lives in BackendStack publishes that function's
 *     execution role ARN to /citadel/<env>/cross-account-hops/<hop>;
 *   - Query.organizationTrustPolicy is resolved by the organisation resolver
 *     and is admin-only in the schema;
 *   - the organisation resolver gets the parameter path and a read grant
 *     scoped to that path (no wildcard resource).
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
import { CROSS_ACCOUNT_HOPS } from "../src/utils/cross-account-hops";

const HOP_PATH = "/citadel/test/cross-account-hops";

/** hop -> handler of the Lambda that runs it, for the hops BackendStack owns. */
const BACKEND_HOPS: Record<string, string> = {
  datastore: "datastore-resolver.handler",
  "import-invoke": "agent-message-handler.handler",
  "import-attest": "agent-config-resolver.handler",
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function roleLogicalId(template: Template, handler: string): string {
  const fn = Object.values(
    template.findResources("AWS::Lambda::Function") as Record<string, Json>,
  ).find((f) => f.Properties.Handler === handler);
  expect(fn).toBeDefined();
  return fn!.Properties.Role["Fn::GetAtt"][0];
}

function hopParameters(template: Template): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const r of Object.values(
    template.findResources("AWS::SSM::Parameter") as Record<string, Json>,
  )) {
    const name = r.Properties.Name;
    if (typeof name === "string" && name.startsWith(`${HOP_PATH}/`)) {
      out[name.slice(HOP_PATH.length + 1)] = r;
    }
  }
  return out;
}

describe("BackendStack: cross-account hop roles and the organisation trust policy", () => {
  let template: Template;
  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, "TestBackendStack", {
      environment: "test",
      env: { account: "123456789012", region: "us-east-1" },
    });
    template = Template.fromStack(stack);
  });

  test.each(Object.entries(BACKEND_HOPS))(
    "hop %s publishes the execution role ARN of %s",
    (hop, handler) => {
      const param = hopParameters(template)[hop];
      expect(param).toBeDefined();
      expect(param.Properties.Type).toBe("String");
      expect(param.Properties.Value).toEqual({
        "Fn::GetAtt": [roleLogicalId(template, handler), "Arn"],
      });
    },
  );

  test("only hops that exist are published (no stray parameter under the path)", () => {
    for (const hop of Object.keys(hopParameters(template))) {
      expect(CROSS_ACCOUNT_HOPS as readonly string[]).toContain(hop);
    }
  });

  test("the organisation resolver gets the parameter path", () => {
    const fn = Object.values(
      template.findResources("AWS::Lambda::Function") as Record<string, Json>,
    ).find((f) => f.Properties.Handler === "organization-resolver.handler");
    expect(
      fn!.Properties.Environment.Variables.CROSS_ACCOUNT_HOPS_PARAMETER_PATH,
    ).toBe(HOP_PATH);
  });

  test("the organisation resolver may read only the hop path", () => {
    const orgRole = roleLogicalId(template, "organization-resolver.handler");
    const statements = Object.values(
      template.findResources("AWS::IAM::Policy") as Record<string, Json>,
    )
      .filter((p) =>
        (p.Properties.Roles ?? []).some((r: Json) => r.Ref === orgRole),
      )
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Json[]);
    const allSsm = statements.filter((st) =>
      [].concat(st.Action).some((a: string) => a.startsWith("ssm:")),
    );
    // The only other SSM statement is the live-membership mode read (CIT-463):
    // GetParameter on that one parameter, which cannot enumerate the hop path.
    const liveMembership = allSsm.filter((st) =>
      JSON.stringify(st.Resource).includes("/citadel/authz/live-membership/"),
    );
    expect(liveMembership).toHaveLength(1);
    expect(liveMembership[0].Action).toBe("ssm:GetParameter");
    expect(JSON.stringify(liveMembership[0].Resource)).not.toContain("*");
    const ssm = allSsm.filter((st) => !liveMembership.includes(st));
    expect(ssm).toHaveLength(1);
    expect(ssm[0].Action).toBe("ssm:GetParametersByPath");
    expect(ssm[0].Effect).toBe("Allow");
    const resources = ([] as string[]).concat(ssm[0].Resource);
    const rendered = JSON.stringify(resources);
    expect(rendered).toContain(`parameter${HOP_PATH}`);
    expect(rendered).toContain(`parameter${HOP_PATH}/*`);
    expect(resources).not.toContain("*");
    expect(rendered).not.toMatch(/parameter\/\*|parameter\*/);
  });

  test("Query.organizationTrustPolicy is resolved by the organisation resolver", () => {
    template.hasResourceProperties("AWS::AppSync::Resolver", {
      TypeName: "Query",
      FieldName: "organizationTrustPolicy",
    });
  });

  test("the query is restricted to the admin group in the schema", () => {
    const schema = fs.readFileSync(
      path.resolve(__dirname, "../src/schema/schema.graphql"),
      "utf-8",
    );
    expect(schema).toMatch(
      /organizationTrustPolicy\(orgId: ID!\): OrganizationTrustPolicy!?\s+@aws_cognito_user_pools\(cognito_groups: \["admin"\]\)/,
    );
    expect(schema).toMatch(/type OrganizationTrustPolicy \{[^}]*orgId: ID!/s);
    expect(schema).toMatch(
      /type OrganizationTrustPolicy \{[^}]*externalId: String!/s,
    );
    expect(schema).toMatch(
      /type OrganizationTrustPolicy \{[^}]*principals: \[CrossAccountHopPrincipal!\]!/s,
    );
    expect(schema).toMatch(
      /type OrganizationTrustPolicy \{[^}]*document: String!/s,
    );
    expect(schema).toMatch(
      /type CrossAccountHopPrincipal \{[^}]*hop: String!/s,
    );
    expect(schema).toMatch(
      /type CrossAccountHopPrincipal \{[^}]*roleArn: String!/s,
    );
  });
});
