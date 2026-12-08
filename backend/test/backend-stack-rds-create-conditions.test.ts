/**
 * CDK synth guard: the datastore-resolver role's rds:CreateDBInstance grant
 * is bounded to the same instance classes and storage cap the adapter
 * enforces in code (rds-limits.ts), so a tenant cannot provision an
 * arbitrarily large instance even if the code check were bypassed.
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
  RDS_ALLOWED_INSTANCE_CLASSES,
  RDS_MAX_ALLOCATED_STORAGE_GIB,
} from "../src/lambda/adapters/rds-limits";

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
  const stack = new BackendStack(app, "DataStoreRdsCreateConditionsStack", {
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

describe("datastore-resolver rds:CreateDBInstance sizing conditions", () => {
  let createStatements: IamStatement[];

  beforeAll(() => {
    createStatements = findStatementsWithAction(
      collectDataStoreResolverPolicyStatements(synthBackendStack()),
      "rds:CreateDBInstance",
    );
  });

  it("restricts rds:DatabaseClass to the adapter allowlist", () => {
    expect(createStatements.length).toBeGreaterThan(0);
    for (const stmt of createStatements) {
      const equals = (stmt.Condition?.StringEquals ?? {}) as Record<
        string,
        unknown
      >;
      const classes = ([] as unknown[]).concat(equals["rds:DatabaseClass"]);
      expect([...classes].sort()).toEqual(
        [...RDS_ALLOWED_INSTANCE_CLASSES].sort(),
      );
    }
  });

  it("caps rds:StorageSize at the adapter maximum", () => {
    for (const stmt of createStatements) {
      const numeric = (stmt.Condition?.NumericLessThanEquals ?? {}) as Record<
        string,
        unknown
      >;
      expect(String(numeric["rds:StorageSize"])).toBe(
        String(RDS_MAX_ALLOCATED_STORAGE_GIB),
      );
    }
  });

  it("requires rds:StorageEncrypted to be true", () => {
    expect(createStatements.length).toBeGreaterThan(0);
    for (const stmt of createStatements) {
      const bool = (stmt.Condition?.Bool ?? {}) as Record<string, unknown>;
      expect(bool["rds:StorageEncrypted"]).toBe("true");
    }
  });

  it("keeps the region and request-tag conditions", () => {
    for (const stmt of createStatements) {
      const serialized = JSON.stringify(stmt.Condition);
      expect(serialized).toContain("aws:RequestedRegion");
      expect(serialized).toContain("aws:RequestTag/citadel:dataStoreId");
    }
  });
});
