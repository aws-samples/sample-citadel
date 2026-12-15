/**
 * governance-stack-release-gate-seed.test.ts — CIT-734.
 *
 * `/citadel/governance/release-gate/<env>` stages the release-aware dispatch
 * gate on its own (arbiter/governance/release_gate_mode.py). It is operator-owned,
 * so it is a create-only seed like `/citadel/governance/enforce/<env>`: a
 * Create-only custom resource calls ssm:PutParameter with Overwrite=false,
 * tolerates ParameterAlreadyExists, and defines no Update or Delete call. A new
 * environment starts `strict` when its name starts with `prod` and `shadow`
 * otherwise.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";
import {
  releaseGateParameterName,
  releaseGateSeedValue,
} from "../lib/release-gate-mode";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function synth(environment: string): Record<string, Json> {
  const { stack } = buildGovernanceStack({ environment });
  return Template.fromStack(stack).toJSON().Resources as Record<string, Json>;
}

function seed(resources: Record<string, Json>, name: string): Json {
  const hit = Object.values(resources).find(
    (r) =>
      r.Type === "Custom::AWS" &&
      JSON.stringify(r.Properties?.Create ?? "").includes(
        `\\"Name\\":\\"${name}\\"`,
      ),
  );
  if (!hit) throw new Error(`no custom resource seeds ${name}`);
  return hit;
}

function call(
  resources: Record<string, Json>,
  name: string,
  which: "Create" | "Update" | "Delete",
): Json | undefined {
  const raw = seed(resources, name).Properties[which];
  if (raw === undefined) return undefined;
  return JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
}

describe("release gate parameter name and seed value", () => {
  test("the name is /citadel/governance/release-gate/<env>", () => {
    expect(releaseGateParameterName("dev")).toBe(
      "/citadel/governance/release-gate/dev",
    );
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
    expect(releaseGateSeedValue(env)).toBe(expected);
  });
});

describe.each([
  ["dev", "shadow"],
  ["test", "shadow"],
  ["staging", "shadow"],
  ["prod", "strict"],
  ["prod2", "strict"],
  ["prod-eu", "strict"],
])("GovernanceStack release-gate mode seed, environment %s", (env, seeded) => {
  const name = `/citadel/governance/release-gate/${env}`;
  let resources: Record<string, Json>;
  beforeAll(() => {
    resources = synth(env);
  });

  test(`a Create call puts ${seeded} with Overwrite=false`, () => {
    expect(call(resources, name, "Create")).toMatchObject({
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

  test("an existing parameter is tolerated, not an error and not overwritten", () => {
    expect(call(resources, name, "Create")?.ignoreErrorCodesMatching).toBe(
      "ParameterAlreadyExists",
    );
  });

  test("updates and deletes never touch the parameter", () => {
    expect(call(resources, name, "Update")).toBeUndefined();
    expect(call(resources, name, "Delete")).toBeUndefined();
  });

  test("the template holds no CloudFormation-managed parameter for it", () => {
    const managed = Object.values(resources).filter(
      (r) => r.Type === "AWS::SSM::Parameter" && r.Properties?.Name === name,
    );
    expect(managed).toEqual([]);
  });

  test("the parameter rejects a value outside permissive|shadow|strict", () => {
    expect(call(resources, name, "Create")?.parameters?.AllowedPattern).toBe(
      "^(permissive|shadow|strict)$",
    );
  });

  test("the seeding role can write only that one parameter", () => {
    const puts = Object.values(resources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => r.Properties?.PolicyDocument.Statement as Json[])
      .filter(
        (st) =>
          st.Action === "ssm:PutParameter" &&
          JSON.stringify(st.Resource).includes(`parameter${name}`),
      );
    expect(puts).toHaveLength(1);
    expect(JSON.stringify(puts[0].Resource)).not.toContain("*");
  });
});
