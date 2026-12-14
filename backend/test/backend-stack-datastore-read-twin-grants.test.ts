/**
 * CIT-787 part 2: what the datastore-resolver Lambda needs to keep the
 * read-only twin role (`citadel-ds-ro-<id>`) of an S3 data store.
 *
 * The twin sits in the citadel-ds-* family, so the resolver's existing grants
 * cover creating, updating and deleting it, under the same datastore
 * permissions boundary. The only addition is to READ one SSM parameter that
 * holds the broker's role ARN (the principal the twin trusts). No new IAM
 * action, no new resource family and no new statement is granted.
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

jest.setTimeout(60000);

const ACCOUNT_ID = "123456789012";
const REGION = "us-east-1";

interface IamStatement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, unknown>;
}

function synthBackendStack(): Template {
  const app = new cdk.App();
  const stack = new BackendStack(app, "DataStoreReadTwinGrantsStack", {
    environment: "test",
    env: { account: ACCOUNT_ID, region: REGION },
  });
  return Template.fromStack(stack);
}

function collectDataStoreResolverPolicyStatements(
  template: Template,
): IamStatement[] {
  const resources = template.toJSON().Resources as Record<
    string,
    { Type: string; Properties?: Record<string, unknown> }
  >;

  const policyStatements: IamStatement[] = [];

  for (const [, resource] of Object.entries(resources)) {
    if (resource.Type !== "AWS::IAM::Policy") continue;
    const doc = resource.Properties?.PolicyDocument as {
      Statement?: IamStatement[];
    };
    if (!doc?.Statement) continue;

    const roles = resource.Properties?.Roles as Array<{ Ref?: string }>;
    const isDataStorePolicy = roles?.some(
      (r) =>
        r.Ref &&
        (r.Ref.includes("DataStoreResolver") ||
          r.Ref.includes("DatastoreResolver") ||
          r.Ref.includes("datastoreresolver")),
    );
    if (!isDataStorePolicy) continue;

    for (const stmt of doc.Statement) {
      policyStatements.push(stmt);
    }
  }

  return policyStatements;
}

function resourcesOf(stmt: IamStatement): unknown[] {
  return ([] as unknown[]).concat(stmt.Resource);
}
function actionsOf(stmt: IamStatement): string[] {
  return ([] as string[]).concat(stmt.Action);
}

describe("CIT-787 part 2 - backend-stack grants of the datastore resolver for the read-only twin", () => {
  let template: Template;
  let statements: IamStatement[];

  beforeAll(() => {
    template = synthBackendStack();
    statements = collectDataStoreResolverPolicyStatements(template);
  });

  it("names the SSM parameter of the broker role in its environment", () => {
    const fns = Object.values(
      template.findResources("AWS::Lambda::Function", {
        Properties: { Handler: "datastore-resolver.handler" },
      }),
    ) as Array<{
      Properties: { Environment: { Variables: Record<string, unknown> } };
    }>;
    expect(fns).toHaveLength(1);
    expect(fns[0].Properties.Environment.Variables).toMatchObject({
      DOCPARSE_BROKER_ROLE_PARAM: "/citadel/docparse-broker-role-test",
    });
  });

  it("may read that parameter, exactly, next to the health monitor's", () => {
    const ssm = statements.filter((s) =>
      actionsOf(s).includes("ssm:GetParameter"),
    );
    const arns = ssm.flatMap(resourcesOf).map((r) => JSON.stringify(r));
    expect(
      arns.filter((a) =>
        a.includes('parameter/citadel/docparse-broker-role-test"'),
      ),
    ).toHaveLength(1);
    for (const s of ssm) {
      expect(resourcesOf(s)).not.toContain("*");
      expect(actionsOf(s)).toEqual(["ssm:GetParameter"]);
    }
  });

  it("creates and writes twin roles only under the datastore family and only with the datastore boundary, as it does for the store's own role", () => {
    const mint = statements.filter((s) =>
      actionsOf(s).includes("iam:CreateRole"),
    );
    const dsMint = mint.filter((s) =>
      resourcesOf(s).some((r) =>
        JSON.stringify(r).includes(":role/citadel-ds-*"),
      ),
    );
    expect(dsMint.length).toBeGreaterThan(0);
    for (const s of dsMint) {
      expect(JSON.stringify(s.Condition)).toContain("iam:PermissionsBoundary");
    }
    // Nothing in the family-wide grant mentions the twin name: it is covered by citadel-ds-*.
    expect(JSON.stringify(statements)).not.toContain("citadel-ds-ro-");
  });
});
