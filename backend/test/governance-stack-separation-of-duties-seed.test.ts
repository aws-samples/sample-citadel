/**
 * governance-stack-separation-of-duties-seed.test.ts — CIT-697.
 *
 * `/citadel/governance/separation-of-duties/<env>` stages the rule that the
 * requester of an execution specification, and the author of a release
 * promoted under strict governance, may not approve it
 * (src/utils/separation-of-duties.ts). It is operator-owned, so it is a
 * create-only seed like `/citadel/governance/enforce/<env>`: a
 * Create-only custom resource calls ssm:PutParameter with Overwrite=false,
 * tolerates ParameterAlreadyExists, and defines no Update or Delete call. A new
 * environment starts `strict` when its name starts with `prod` and `shadow`
 * otherwise.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";
import {
  separationOfDutiesParameterName,
  separationOfDutiesSeedValue,
} from "../lib/separation-of-duties-mode";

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

describe("separation-of-duties parameter name and seed value", () => {
  test("the name is /citadel/governance/separation-of-duties/<env>", () => {
    expect(separationOfDutiesParameterName("dev")).toBe(
      "/citadel/governance/separation-of-duties/dev",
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
    expect(separationOfDutiesSeedValue(env)).toBe(expected);
  });
});

describe.each([
  ["dev", "shadow"],
  ["test", "shadow"],
  ["staging", "shadow"],
  ["prod", "strict"],
  ["prod2", "strict"],
  ["prod-eu", "strict"],
])(
  "GovernanceStack separation-of-duties mode seed, environment %s",
  (env, seeded) => {
    const name = `/citadel/governance/separation-of-duties/${env}`;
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

describe("GovernanceStack separation-of-duties wiring", () => {
  const ENV = "test";
  const name = `/citadel/governance/separation-of-duties/${ENV}`;
  let govResources: Record<string, Json>;
  let backendResources: Record<string, Json>;

  beforeAll(() => {
    const { stack, app } = buildGovernanceStack({ environment: ENV });
    govResources = Template.fromStack(stack).toJSON().Resources;
    const backend = app.node.findChild(
      "MockBackendStackGovernanceFixture",
    ) as import("aws-cdk-lib").Stack;
    backendResources = Template.fromStack(backend).toJSON().Resources;
  });

  function fn(handler: string): Json {
    const hit = Object.values(govResources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" && r.Properties?.Handler === handler,
    );
    if (!hit) throw new Error(`no function with handler ${handler}`);
    return hit;
  }

  function getParameterStatements(resources: Record<string, Json>): Json[] {
    return Object.values(resources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => r.Properties?.PolicyDocument.Statement as Json[])
      .filter(
        (st) =>
          st.Action === "ssm:GetParameter" &&
          JSON.stringify(st.Resource).includes(`parameter${name}`),
      );
  }

  test("the execution-specification function names the parameter", () => {
    expect(
      fn("execspec-resolver.handler").Properties.Environment.Variables
        .SEPARATION_OF_DUTIES_PARAMETER,
    ).toBe(name);
  });

  test("the release-pointer function names the parameter", () => {
    expect(
      fn("environment-release-pointer-resolver.handler").Properties.Environment
        .Variables.SEPARATION_OF_DUTIES_PARAMETER,
    ).toBe(name);
  });

  test("the execution-specification role can read exactly that parameter", () => {
    const stmts = getParameterStatements(govResources);
    expect(stmts).toHaveLength(1);
    expect(JSON.stringify(stmts[0].Resource)).not.toContain("*");
    const roleId = (
      fn("execspec-resolver.handler").Properties.Role as {
        "Fn::GetAtt": string[];
      }
    )["Fn::GetAtt"][0];
    const policy = Object.values(govResources).find(
      (r) =>
        r.Type === "AWS::IAM::Policy" &&
        JSON.stringify(r.Properties?.PolicyDocument).includes(
          `parameter${name}`,
        ) &&
        JSON.stringify(r.Properties?.PolicyDocument).includes(
          "ssm:GetParameter",
        ),
    ) as Json;
    expect(policy.Properties.Roles).toEqual([{ Ref: roleId }]);
  });

  test("the release-pointer writer role can read exactly that parameter", () => {
    const stmts = getParameterStatements(backendResources);
    expect(stmts).toHaveLength(1);
    expect(JSON.stringify(stmts[0].Resource)).not.toContain("*");
    const policy = Object.values(backendResources).find(
      (r) =>
        r.Type === "AWS::IAM::Policy" &&
        JSON.stringify(r.Properties?.PolicyDocument).includes(
          `parameter${name}`,
        ) &&
        JSON.stringify(r.Properties?.PolicyDocument).includes(
          "ssm:GetParameter",
        ),
    ) as Json;
    expect(JSON.stringify(policy.Properties.Roles)).toContain(
      "EnvironmentReleasePointerWriterRole",
    );
  });

  test("no other function of the stack can read it", () => {
    const readers = Object.values(govResources)
      .filter(
        (r) =>
          r.Type === "AWS::Lambda::Function" &&
          r.Properties?.Environment?.Variables?.SEPARATION_OF_DUTIES_PARAMETER,
      )
      .map((r) => r.Properties.Handler)
      .sort();
    expect(readers).toEqual([
      "environment-release-pointer-resolver.handler",
      "execspec-resolver.handler",
    ]);
  });
});
