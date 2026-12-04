/**
 * governance-stack-seed-mode.test.ts — CIT-562.
 *
 * What GovernanceEnforceParam is seeded with, per environment, and what the
 * effective_at trigger is told. A fresh production-like deployment must start in
 * shadow (evaluate, record would-block evidence, block nothing yet) instead of
 * permissive; dev keeps permissive; permissive on staging or prod needs a dated
 * acknowledgement and synth refuses without one.
 */
import { Template } from "aws-cdk-lib/assertions";
import { buildGovernanceStack } from "./helpers/governance-stack-fixture";

const SEED_ENV = "GOVERNANCE_SEED_MODE";
const ACK_ENV = "GOVERNANCE_PERMISSIVE_ACK_UNTIL";

function synth(
  environment: string,
  context: Record<string, unknown> = {},
): Template {
  const { stack } = buildGovernanceStack({ environment, context });
  return Template.fromStack(stack);
}

/**
 * The value a seed custom resource puts when the parameter is absent. The
 * parameters are create-only seeds (CIT-558), not AWS::SSM::Parameter
 * resources, so the seeded value lives in the custom resource's Create call.
 */
function seededValue(
  template: Template,
  parameterName: string,
): { Value: string; Description: string } {
  const seeds = Object.values(template.findResources("Custom::AWS")).filter(
    (r) =>
      JSON.stringify(
        (r.Properties as Record<string, unknown>).Create ?? "",
      ).includes(`\\"Name\\":\\"${parameterName}\\"`),
  );
  expect(seeds).toHaveLength(1);
  const create = JSON.parse(
    (seeds[0].Properties as Record<string, string>).Create,
  ) as { parameters: { Value: string; Description: string } };
  return create.parameters;
}

function enforceParam(
  template: Template,
  environment: string,
): { Value: string; Description: string } {
  return seededValue(template, `/citadel/governance/enforce/${environment}`);
}

describe("GovernanceEnforceParam seed per environment", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of [SEED_ENV, ACK_ENV]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test.each(["dev", "test"])("%s seeds permissive", (environment) => {
    expect(enforceParam(synth(environment), environment).Value).toBe(
      "permissive",
    );
  });

  test.each(["staging", "prod"])(
    "%s seeds shadow on a fresh deployment",
    (environment) => {
      expect(enforceParam(synth(environment), environment).Value).toBe(
        "shadow",
      );
    },
  );

  test("the description names the per-environment default", () => {
    const description = enforceParam(synth("prod"), "prod").Description;
    expect(description).toMatch(/production-like/i);
    expect(description).toMatch(/shadow/);
  });

  test("effective_at still starts empty: the trigger stamps it, not the template", () => {
    expect(
      seededValue(synth("prod"), "/citadel/governance/effective_at/prod").Value,
    ).toBe("__EMPTY__");
  });

  test("staging refuses permissive without an acknowledgement", () => {
    process.env[SEED_ENV] = "permissive";
    expect(() => synth("staging")).toThrow(/GOVERNANCE_PERMISSIVE_ACK_UNTIL/);
  });

  test("prod accepts permissive with a future acknowledgement", () => {
    process.env[SEED_ENV] = "permissive";
    process.env[ACK_ENV] = "2099-01-01";
    expect(enforceParam(synth("prod"), "prod").Value).toBe("permissive");
  });

  test("prod refuses permissive once the acknowledgement date has passed", () => {
    process.env[SEED_ENV] = "permissive";
    process.env[ACK_ENV] = "2020-01-01";
    expect(() => synth("prod")).toThrow(/expired/);
  });

  test("prod refuses a strict seed", () => {
    process.env[SEED_ENV] = "strict";
    expect(() => synth("prod")).toThrow(/setGovernanceMode/);
  });

  test("dev may be seeded strict to exercise blocking locally", () => {
    process.env[SEED_ENV] = "strict";
    expect(enforceParam(synth("dev"), "dev").Value).toBe("strict");
  });

  test("a bad context value is refused", () => {
    expect(() => synth("dev", { governanceSeedMode: "enforce" })).toThrow(
      /permissive, shadow, strict/,
    );
  });
});

describe("GovernanceEffectiveAtTrigger", () => {
  test("carries the seed mode, so changing the seed re-runs the trigger on an existing environment", () => {
    const resources = synth("prod").findResources(
      "AWS::CloudFormation::CustomResource",
    );
    const triggers = Object.entries(resources).filter(([id]) =>
      id.startsWith("GovernanceEffectiveAtTrigger"),
    );
    expect(triggers).toHaveLength(1);
    expect(
      (triggers[0][1].Properties as Record<string, unknown>).SeedMode,
    ).toBe("shadow");
  });

  test("a dev deployment records permissive", () => {
    const resources = synth("dev").findResources(
      "AWS::CloudFormation::CustomResource",
    );
    const [trigger] = Object.entries(resources).filter(([id]) =>
      id.startsWith("GovernanceEffectiveAtTrigger"),
    );
    expect((trigger[1].Properties as Record<string, unknown>).SeedMode).toBe(
      "permissive",
    );
  });
});
