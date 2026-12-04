/**
 * governance-stack-mode-seeds.test.ts — CIT-558.
 *
 * `/citadel/governance/enforce/<env>` and `/citadel/governance/effective_at/<env>`
 * are operator-owned: `setGovernanceMode` writes them. They used to be
 * AWS::SSM::Parameter resources, so CloudFormation reapplied the template value
 * (the GitSha tag changes on every commit) and a redeploy was expected to undo a
 * `strict` flip. They are now create-only seeds, the RoleGateModeSeed pattern
 * (decision 78894f36): a Create-only custom resource calls ssm:PutParameter with
 * Overwrite=false, tolerates ParameterAlreadyExists, and defines no Update or
 * Delete call. The template holds no AWS::SSM::Parameter for either name.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ENV = "prod";
const ENFORCE = `/citadel/governance/enforce/${ENV}`;
const EFFECTIVE_AT = `/citadel/governance/effective_at/${ENV}`;

let template: Template;
let resources: Record<
  string,
  { Type: string; Properties?: Json; DependsOn?: string[] }
>;

beforeAll(() => {
  const { stack } = buildGovernanceStack({ environment: ENV });
  template = Template.fromStack(stack);
  resources = template.toJSON().Resources;
});

function seed(name: string): { logicalId: string; props: Json } {
  const hit = Object.entries(resources).find(
    ([, r]) =>
      r.Type === "Custom::AWS" &&
      JSON.stringify(r.Properties?.Create ?? "").includes(
        `\\"Name\\":\\"${name}\\"`,
      ),
  );
  if (!hit) throw new Error(`no custom resource seeds ${name}`);
  return { logicalId: hit[0], props: hit[1].Properties as Json };
}

function call(
  name: string,
  which: "Create" | "Update" | "Delete",
): Json | undefined {
  const raw = seed(name).props[which];
  if (raw === undefined) return undefined;
  return JSON.parse(
    typeof raw === "string" ? raw : JSON.stringify(raw),
  ) as Json;
}

describe.each([
  [ENFORCE, "shadow"],
  [EFFECTIVE_AT, "__EMPTY__"],
])("create-only seed for %s", (name, seedValue) => {
  test("the template holds no CloudFormation-managed parameter for it", () => {
    const managed = Object.values(resources).filter(
      (r) => r.Type === "AWS::SSM::Parameter" && r.Properties?.Name === name,
    );
    expect(managed).toEqual([]);
  });

  test("a Create call puts the parameter with Overwrite=false", () => {
    expect(call(name, "Create")).toMatchObject({
      service: "SSM",
      action: "putParameter",
      parameters: {
        Name: name,
        Value: seedValue,
        Type: "String",
        Overwrite: false,
      },
    });
  });

  test("an existing parameter is tolerated, not an error and not overwritten", () => {
    expect(call(name, "Create")?.ignoreErrorCodesMatching).toBe(
      "ParameterAlreadyExists",
    );
  });

  test("updates and deletes never touch the parameter", () => {
    expect(call(name, "Update")).toBeUndefined();
    expect(call(name, "Delete")).toBeUndefined();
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
    expect(puts[0].Action).toBe("ssm:PutParameter");
  });
});

describe("enforce seed details", () => {
  test("keeps the allowed-value pattern the managed parameter had", () => {
    expect(call(ENFORCE, "Create")?.parameters?.AllowedPattern).toBe(
      "^(permissive|shadow|strict)$",
    );
  });

  test("the description names the per-environment default", () => {
    const description = call(ENFORCE, "Create")?.parameters?.Description;
    expect(description).toMatch(/production-like/i);
    expect(description).toMatch(/shadow/);
  });

  test("dev seeds permissive", () => {
    const { stack } = buildGovernanceStack({ environment: "dev" });
    const dev = Template.fromStack(stack).toJSON()
      .Resources as typeof resources;
    const hit = Object.values(dev).find(
      (r) =>
        r.Type === "Custom::AWS" &&
        JSON.stringify(r.Properties?.Create ?? "").includes(
          "/citadel/governance/enforce/dev",
        ),
    );
    expect(JSON.parse(hit?.Properties?.Create).parameters.Value).toBe(
      "permissive",
    );
  });
});

describe("effective_at trigger and writer", () => {
  function triggerEntry() {
    const hit = Object.entries(resources).find(([id]) =>
      id.startsWith("GovernanceEffectiveAtTrigger"),
    );
    if (!hit) throw new Error("no GovernanceEffectiveAtTrigger");
    return hit[1];
  }

  test("the trigger waits for both seeds, so a fresh environment finds both parameters", () => {
    const deps = (triggerEntry().DependsOn ?? []).join(" ");
    expect(deps).toContain(seed(ENFORCE).logicalId);
    expect(deps).toContain(seed(EFFECTIVE_AT).logicalId);
  });

  test("the writer function gets the parameter names, not references to managed parameters", () => {
    const fn = Object.values(resources).find(
      (r) =>
        r.Type === "AWS::Lambda::Function" &&
        r.Properties?.Environment?.Variables?.ENFORCE_PARAM_NAME,
    );
    expect(fn?.Properties?.Environment?.Variables).toMatchObject({
      ENFORCE_PARAM_NAME: ENFORCE,
      EFFECTIVE_AT_PARAM_NAME: EFFECTIVE_AT,
    });
  });

  test("the writer can read and write exactly the two parameters, no wildcard", () => {
    const statements = Object.values(resources)
      .filter((r) => r.Type === "AWS::IAM::Policy")
      .flatMap((r) => r.Properties?.PolicyDocument.Statement as Json[])
      .filter((st) => [st.Action].flat().includes("ssm:GetParameter"));
    const writer = statements.find(
      (st) =>
        JSON.stringify(st.Resource).includes(`parameter${ENFORCE}`) &&
        JSON.stringify(st.Resource).includes(`parameter${EFFECTIVE_AT}`),
    );
    expect(writer).toBeDefined();
    expect(writer?.Action).toEqual(["ssm:GetParameter", "ssm:PutParameter"]);
    expect(JSON.stringify(writer?.Resource)).not.toContain("*");
  });
});
