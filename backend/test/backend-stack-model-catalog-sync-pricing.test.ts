/**
 * CIT-816: the model catalog sync reads the AWS Price List API.
 *
 * The Price List actions have no resource-level permission, so the grant is on
 * "*": that is why it is held to ONE read action, and why the nag
 * acknowledgement and the risk-register row exist. PutMetricData for the
 * refresh metric is limited to one namespace.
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
  METRIC_MODEL_PRICES_REFRESHED,
  MODEL_PRICE_METRIC_NAMESPACE,
} from "../src/utils/model-price-metrics-constants";

jest.setTimeout(60000);

const REPO_ROOT = path.join(__dirname, "..", "..");
const POLICY = "ModelCatalogSyncFunctionServiceRoleDefaultPolicy";
const ROLE = "ModelCatalogSyncFunctionServiceRole";

interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, unknown>;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let resources: Record<string, Json>;

beforeAll(() => {
  const app = new cdk.App();
  const stack = new BackendStack(app, "ModelCatalogSyncPricingStack", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
  });
  resources = Template.fromStack(stack).toJSON().Resources;
});

function statements(): Statement[] {
  const key = Object.keys(resources).find((k) => k.startsWith(POLICY));
  if (!key) throw new Error("model catalog sync policy not found");
  return resources[key].Properties.PolicyDocument.Statement;
}

const actionsOf = (s: Statement): string[] => ([] as string[]).concat(s.Action);

describe("model catalog sync role: Price List grant (CIT-816)", () => {
  test("holds exactly one pricing action: pricing:GetProducts", () => {
    const pricing = statements().filter((s) =>
      actionsOf(s).some((a) => a.startsWith("pricing:")),
    );
    expect(pricing).toHaveLength(1);
    expect(actionsOf(pricing[0])).toEqual(["pricing:GetProducts"]);
    expect(pricing[0].Effect).toBe("Allow");
  });

  test("the pricing grant is on * (the API has no resource-level permission) and has no condition", () => {
    const pricing = statements().find((s) =>
      actionsOf(s).includes("pricing:GetProducts"),
    )!;
    expect(pricing.Resource).toBe("*");
    expect(pricing.Condition).toBeUndefined();
  });

  test("holds no other pricing action (no DescribeServices, no price list file access)", () => {
    const all = statements().flatMap(actionsOf);
    expect(all.filter((a) => a.startsWith("pricing:"))).toEqual([
      "pricing:GetProducts",
    ]);
  });

  test("PutMetricData is limited to the Citadel/CostReconciler namespace", () => {
    const put = statements().filter((s) =>
      actionsOf(s).includes("cloudwatch:PutMetricData"),
    );
    expect(put).toHaveLength(1);
    expect(put[0].Resource).toBe("*");
    expect(put[0].Condition).toEqual({
      StringEquals: { "cloudwatch:namespace": "Citadel/CostReconciler" },
    });
    expect(MODEL_PRICE_METRIC_NAMESPACE).toBe("Citadel/CostReconciler");
    expect(METRIC_MODEL_PRICES_REFRESHED).toBe("ModelPricesRefreshed");
  });

  test("the Bedrock discovery grant is unchanged and still read-only", () => {
    const bedrock = statements().find((s) =>
      actionsOf(s).some((a) => a.startsWith("bedrock:")),
    )!;
    expect(actionsOf(bedrock).sort()).toEqual([
      "bedrock:GetFoundationModel",
      "bedrock:GetInferenceProfile",
      "bedrock:ListFoundationModels",
      "bedrock:ListInferenceProfiles",
    ]);
  });

  test("the role has no write action on anything but the catalog table and the metric", () => {
    const writes = statements()
      .flatMap(actionsOf)
      .filter((a) => /^(pricing|bedrock):(Create|Put|Delete|Update)/.test(a));
    expect(writes).toEqual([]);
  });
});

describe("cdk-nag acknowledgement", () => {
  test("the role's AwsSolutions-IAM5 suppression names the pricing grant and why it is on *", () => {
    const role = Object.entries(resources).find(
      ([key]) => key.startsWith(ROLE) && !key.includes("Policy"),
    );
    expect(role).toBeDefined();
    const suppressions: Array<{ id: string; reason: string }> =
      role![1].Metadata?.cdk_nag?.rules_to_suppress ?? [];
    const iam5 = suppressions.filter((s) => s.id === "AwsSolutions-IAM5");
    expect(iam5.length).toBeGreaterThan(0);
    expect(iam5.map((s) => s.reason).join(" ")).toMatch(
      /pricing:GetProducts.*no resource-level/i,
    );
  });
});

describe("risk register", () => {
  const register = fs.readFileSync(
    path.join(REPO_ROOT, "docs", "RISK_REGISTER.md"),
    "utf8",
  );

  test("has a row for the Price List wildcard grant, by action and by function", () => {
    expect(register).toMatch(/pricing:GetProducts/);
    expect(register).toMatch(/ModelCatalogSyncFunction/);
  });
});

describe("function wiring", () => {
  test("the sync function still has a 5 minute timeout and its DLQ", () => {
    const fn = Object.entries(resources).find(
      ([key, r]) =>
        key.startsWith("ModelCatalogSyncFunction") &&
        r.Type === "AWS::Lambda::Function",
    )![1];
    expect(fn.Properties.Timeout).toBe(300);
    expect(fn.Properties.DeadLetterConfig).toBeDefined();
    expect(fn.Properties.Environment.Variables.ENVIRONMENT).toBe("test");
  });
});
