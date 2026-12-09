/**
 * backend-stack-role-gate-seed-value.test.ts — CIT-657 PR 4.
 *
 * `/citadel/authz/role-gate/<env>` is a create-only seed in BackendStack. A NEW
 * environment starts `strict` when its name starts with `prod` and `shadow`
 * otherwise, the rule of the release gate (lib/release-gate-mode.ts). The seed
 * stays create-only: an existing parameter is never rewritten, so an
 * environment that already holds `strict` or `shadow` keeps its value.
 */
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";
import { scaffoldBackendAssetDirs } from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);

for (const dir of [
  path.resolve(__dirname, "../src/lambda/seed-admin-user"),
  path.resolve(__dirname, "../src/lambda/seed-organizations"),
]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

import { BackendStack } from "../lib/backend-stack";
import {
  roleGateParameterName,
  roleGateSeedValue,
} from "../lib/role-gate-mode";

jest.setTimeout(60000);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("role gate seed value rule", () => {
  test("the name is /citadel/authz/role-gate/<env>", () => {
    expect(roleGateParameterName("dev")).toBe("/citadel/authz/role-gate/dev");
  });

  test.each([
    ["dev", "shadow"],
    ["test", "shadow"],
    ["staging", "shadow"],
    ["preprod", "shadow"],
    ["devprod", "shadow"],
    ["Prod", "shadow"],
    ["prod", "strict"],
    ["production", "strict"],
    ["prod-eu", "strict"],
    ["prod2", "strict"],
  ])("environment %s seeds %s", (env, expected) => {
    expect(roleGateSeedValue(env)).toBe(expected);
  });
});

describe.each([
  ["dev", "shadow"],
  ["test", "shadow"],
  ["prod", "strict"],
  ["production", "strict"],
  ["prod-eu", "strict"],
])("BackendStack role-gate seed, environment %s", (env, seeded) => {
  const name = `/citadel/authz/role-gate/${env}`;
  let resources: Record<string, Json>;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new BackendStack(app, `RoleGateSeed-${env}`, {
      environment: env,
      env: { account: "123456789012", region: "us-east-1" },
    });
    resources = Template.fromStack(stack).toJSON().Resources;
  });

  function seed(): Json {
    const hit = Object.values(resources).find(
      (r) =>
        r.Type === "Custom::AWS" &&
        JSON.stringify(r.Properties?.Create ?? "").includes(
          `\\"Name\\":\\"${name}\\"`,
        ),
    );
    if (!hit) throw new Error(`no custom resource seeds ${name}`);
    return hit.Properties as Json;
  }

  function call(which: "Create" | "Update" | "Delete"): Json | undefined {
    const raw = seed()[which];
    if (raw === undefined) return undefined;
    return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  }

  test(`a Create call puts ${seeded} with Overwrite=false`, () => {
    expect(call("Create")).toMatchObject({
      service: "SSM",
      action: "putParameter",
      parameters: {
        Name: name,
        Value: seeded,
        Type: "String",
        Overwrite: false,
      },
    });
  });

  test("an existing parameter is tolerated and not overwritten", () => {
    expect(call("Create")?.ignoreErrorCodesMatching).toBe(
      "ParameterAlreadyExists",
    );
  });

  test("updates and deletes never touch the parameter", () => {
    expect(call("Update")).toBeUndefined();
    expect(call("Delete")).toBeUndefined();
  });

  test("the template holds no CloudFormation-managed parameter for it", () => {
    const managed = Object.values(resources).filter(
      (r) => r.Type === "AWS::SSM::Parameter" && r.Properties?.Name === name,
    );
    expect(managed).toEqual([]);
  });

  test("the Description names the environment-aware initial value", () => {
    const description = String(call("Create")?.parameters?.Description);
    expect(description).toContain("strict in a production environment");
    expect(description).toContain("shadow otherwise");
  });
});
