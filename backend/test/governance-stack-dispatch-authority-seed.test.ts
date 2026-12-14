/**
 * governance-stack-dispatch-authority-seed.test.ts — CIT-817.
 *
 * `/citadel/governance/dispatch-authority/<env>` stages the Step Runner's
 * authority gate on its own (arbiter/governance/dispatch_authority_mode.py). It
 * is operator-owned, so it is a create-only seed like the release gate's: a
 * Create-only custom resource calls ssm:PutParameter with Overwrite=false,
 * tolerates ParameterAlreadyExists, and defines no Update or Delete call. A new
 * environment starts `strict` when its name starts with `prod` and `shadow`
 * otherwise.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";
import {
  dispatchAuthorityParameterName,
  dispatchAuthoritySeedValue,
} from "../lib/dispatch-authority-mode";
import { releaseGateSeedValue } from "../lib/release-gate-mode";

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

describe("dispatch authority parameter name and seed value", () => {
  test("the name is /citadel/governance/dispatch-authority/<env>", () => {
    expect(dispatchAuthorityParameterName("dev")).toBe(
      "/citadel/governance/dispatch-authority/dev",
    );
  });

  test.each([
    ["dev", "shadow"],
    ["staging", "shadow"],
    ["preprod", "shadow"],
    ["Prod", "shadow"],
    ["prod", "strict"],
    ["production", "strict"],
    ["prod-eu", "strict"],
  ])("environment %s seeds %s", (env, expected) => {
    expect(dispatchAuthoritySeedValue(env)).toBe(expected);
  });

  test("it follows the release gate's rule for what a production environment is", () => {
    for (const env of ["dev", "prod", "prod2", "devprod", "Prod"]) {
      expect(dispatchAuthoritySeedValue(env)).toBe(releaseGateSeedValue(env));
    }
  });
});

describe.each([
  ["dev", "shadow"],
  ["staging", "shadow"],
  ["prod", "strict"],
  ["prod-eu", "strict"],
])(
  "GovernanceStack dispatch-authority mode seed, environment %s",
  (env, seeded) => {
    const name = `/citadel/governance/dispatch-authority/${env}`;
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
  },
);
