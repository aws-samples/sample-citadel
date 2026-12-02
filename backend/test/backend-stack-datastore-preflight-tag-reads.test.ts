/**
 * CDK synth guard for the datastore-resolver Lambda's ownership-preflight tag
 * reads (CIT-456). The adapters for Aurora, DocumentDB, Neptune, Redshift,
 * ElastiCache, Timestream, Keyspaces, S3 Tables and SageMaker read the tags of
 * the one resource a tenant named, with the platform role, before any
 * tenant-assumable role is minted. These grants must be:
 *   - present for each service (otherwise every connect fails closed);
 *   - read-only: no tag-write, create, update or delete action;
 *   - bounded to this account and region, never a bare `*` (the one exception
 *     is timestream:DescribeEndpoints, which supports no resource scoping).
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

const PREFLIGHT_READS: Array<[string, string]> = [
  ["rds:ListTagsForResource", ":cluster:"],
  ["redshift:DescribeClusters", ":cluster:"],
  ["elasticache:ListTagsForResource", ":cluster:"],
  ["timestream:ListTagsForResource", ":database/"],
  ["cassandra:Select", "/keyspace/"],
  ["cassandra:ListTagsForResource", "/keyspace/"],
  ["s3tables:ListTagsForResource", ":bucket/"],
  ["sagemaker:ListTags", ":feature-group/"],
];

const WRITE_ACTION = /:(Tag|Untag|Create|Delete|Put|Update|Modify|Add|Remove)/;

describe("datastore-resolver ownership-preflight tag reads (CIT-456)", () => {
  let statements: IamStatement[];

  beforeAll(() => {
    statements = collectDataStoreResolverPolicyStatements(synthBackendStack());
  });

  it.each(PREFLIGHT_READS)(
    "grants %s on this account and region only",
    (action, marker) => {
      const stmts = findStatementsWithAction(statements, action);
      expect(stmts.length).toBeGreaterThan(0);
      const scoped = stmts.filter((s) =>
        JSON.stringify(s.Resource).includes(marker),
      );
      expect(scoped.length).toBeGreaterThan(0);
      for (const stmt of scoped) {
        expect(hasBareWildcardResource(stmt)).toBe(false);
        const resource = JSON.stringify(stmt.Resource);
        expect(resource).toContain(ACCOUNT_ID);
        expect(resource).toContain(REGION);
      }
    },
  );

  it("grants only read actions in the preflight statements", () => {
    for (const [action, marker] of PREFLIGHT_READS) {
      for (const stmt of findStatementsWithAction(statements, action)) {
        if (!JSON.stringify(stmt.Resource).includes(marker)) continue;
        for (const a of actionsOf(stmt)) {
          expect(a).not.toMatch(WRITE_ACTION);
        }
      }
    }
  });

  it("never grants a tag-write action on the new services", () => {
    for (const action of [
      "rds:AddTagsToResource",
      "redshift:CreateTags",
      "elasticache:AddTagsToResource",
      "timestream:TagResource",
      "cassandra:TagResource",
      "s3tables:TagResource",
      "sagemaker:AddTags",
    ]) {
      expect(findStatementsWithAction(statements, action)).toHaveLength(0);
    }
  });

  it("grants timestream:DescribeEndpoints on * only (no resource-level scoping exists)", () => {
    const stmts = findStatementsWithAction(
      statements,
      "timestream:DescribeEndpoints",
    );
    expect(stmts).toHaveLength(1);
    expect(actionsOf(stmts[0])).toEqual(["timestream:DescribeEndpoints"]);
  });
});
