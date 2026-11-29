/**
 * CDK synth guard for the datastore-resolver Lambda's DynamoDB / RDS grants.
 *
 * The adapters verify resource tags in code before deleting or connecting
 * (resource-ownership.ts). These grants must give them exactly what that code
 * needs and nothing that lets them re-tag someone else's resource:
 *   - no dynamodb:TagResource / rds:AddTagsToResource (the adapters never
 *     write tags to a pre-existing resource);
 *   - dynamodb:ListTagsOfResource so the tags can be read;
 *   - connect-preflight reads (DescribeTable / DescribeDBInstances) that work
 *     on tables/instances an operator opted in with citadel:orgId;
 *   - destructive verbs still gated on a citadel:dataStoreId resource tag.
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
  const stack = new BackendStack(app, "DataStoreOwnershipGrantsStack", {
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

function findStatementsWithAction(
  statements: IamStatement[],
  action: string,
): IamStatement[] {
  return statements.filter((stmt) => {
    const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
    return actions.includes(action);
  });
}

function hasBareWildcardResource(stmt: IamStatement): boolean {
  const resources = Array.isArray(stmt.Resource)
    ? stmt.Resource
    : [stmt.Resource];
  return resources.includes("*");
}

function actionsOf(stmt: IamStatement): string[] {
  return Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
}

function conditionKeys(stmt: IamStatement): string {
  return JSON.stringify(stmt.Condition ?? {});
}

describe("datastore-resolver DynamoDB/RDS ownership grants", () => {
  let statements: IamStatement[];

  beforeAll(() => {
    statements = collectDataStoreResolverPolicyStatements(synthBackendStack());
  });

  it("never grants dynamodb:TagResource (adapters must not re-tag existing tables)", () => {
    expect(
      findStatementsWithAction(statements, "dynamodb:TagResource"),
    ).toHaveLength(0);
  });

  it("never grants rds:AddTagsToResource (adapters must not re-tag existing instances)", () => {
    expect(
      findStatementsWithAction(statements, "rds:AddTagsToResource"),
    ).toHaveLength(0);
  });

  it("grants dynamodb:ListTagsOfResource on this account+region tables, not on a bare wildcard", () => {
    const stmts = findStatementsWithAction(
      statements,
      "dynamodb:ListTagsOfResource",
    );
    expect(stmts.length).toBeGreaterThan(0);
    for (const stmt of stmts) {
      expect(hasBareWildcardResource(stmt)).toBe(false);
      expect(JSON.stringify(stmt.Resource)).toContain("table/");
    }
  });

  it("keeps DeleteTable gated on a citadel:dataStoreId resource tag", () => {
    const stmts = findStatementsWithAction(statements, "dynamodb:DeleteTable");
    expect(stmts.length).toBeGreaterThan(0);
    for (const stmt of stmts) {
      expect(conditionKeys(stmt)).toContain(
        "aws:ResourceTag/citadel:dataStoreId",
      );
    }
  });

  it("keeps DeleteDBInstance gated on a citadel:dataStoreId resource tag", () => {
    const stmts = findStatementsWithAction(statements, "rds:DeleteDBInstance");
    expect(stmts.length).toBeGreaterThan(0);
    for (const stmt of stmts) {
      expect(conditionKeys(stmt)).toContain(
        "aws:ResourceTag/citadel:dataStoreId",
      );
    }
  });

  it("allows DescribeTable on org-tagged tables for the connect preflight", () => {
    const stmts = findStatementsWithAction(
      statements,
      "dynamodb:DescribeTable",
    );
    expect(
      stmts.some((s) =>
        conditionKeys(s).includes("aws:ResourceTag/citadel:orgId"),
      ),
    ).toBe(true);
    for (const stmt of stmts) {
      expect(hasBareWildcardResource(stmt)).toBe(false);
    }
  });

  it("allows DescribeDBInstances on org-tagged instances for the connect preflight", () => {
    const stmts = findStatementsWithAction(
      statements,
      "rds:DescribeDBInstances",
    );
    expect(
      stmts.some((s) =>
        conditionKeys(s).includes("aws:ResourceTag/citadel:orgId"),
      ),
    ).toBe(true);
    for (const stmt of stmts) {
      expect(hasBareWildcardResource(stmt)).toBe(false);
    }
  });

  it("does not let the connect-preflight read statements delete or write anything", () => {
    const readOnly = statements.filter((s) =>
      conditionKeys(s).includes("aws:ResourceTag/citadel:orgId"),
    );
    expect(readOnly.length).toBeGreaterThan(0);
    for (const stmt of readOnly) {
      for (const action of actionsOf(stmt)) {
        expect(action).toMatch(/:(Describe|List)/);
      }
    }
  });
});
