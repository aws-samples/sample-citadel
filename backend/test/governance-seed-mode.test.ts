/**
 * governance-seed-mode.test.ts — CIT-562.
 *
 * A fresh production-like deployment must block, not only evaluate. The seeded
 * governance mode and the approval-gate default are chosen per environment:
 * dev, test and any other non-production name keep the permissive seed and the
 * inert approval gate; staging and production seed `shadow` and turn the gate
 * on. Seeding `permissive` there needs a dated acknowledgement, and synth
 * refuses once the date has passed.
 */
import * as cdk from "aws-cdk-lib";
import {
  GOVERNANCE_PERMISSIVE_ACK_ENV,
  GOVERNANCE_SEED_MODE_ENV,
  defaultApprovalGateEnabled,
  isGovernedByDefaultEnvironment,
  resolveGovernanceSeedMode,
} from "../lib/governance-seed-mode";

const NOW = new Date("2026-12-04T10:00:00Z");

function scope(context: Record<string, unknown> = {}): cdk.Stack {
  const app = new cdk.App({
    context: { "aws:cdk:bundling-stacks": [], ...context },
  });
  return new cdk.Stack(app, "SeedModeStack");
}

describe("governance seed mode", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of [GOVERNANCE_SEED_MODE_ENV, GOVERNANCE_PERMISSIVE_ACK_ENV]) {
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

  describe("isGovernedByDefaultEnvironment", () => {
    test.each([
      "staging",
      "stage",
      "preprod",
      "pre-prod",
      "prod",
      "production",
      "prod-eu",
      "prd",
    ])("%s is governed by default", (env) => {
      expect(isGovernedByDefaultEnvironment(env)).toBe(true);
    });
    test.each(["dev", "test", "local", "sandbox", "ci", "alice", "devprod"])(
      "%s is not",
      (env) => {
        expect(isGovernedByDefaultEnvironment(env)).toBe(false);
      },
    );
    // CIT-614: a name that only starts like a production name refuses to
    // guess (the shared classifier, environment-class.ts).
    test.each(["product-demo", "prodeu", "preproduction", "stager"])(
      "%s is ambiguous and throws",
      (env) => {
        expect(() => isGovernedByDefaultEnvironment(env)).toThrow(
          /ENVIRONMENT_CLASS=production/,
        );
        expect(() => defaultApprovalGateEnabled(env)).toThrow(
          /ENVIRONMENT_CLASS=production/,
        );
      },
    );
  });

  describe("defaults per environment", () => {
    test.each(["dev", "test", "local"])(
      "%s seeds permissive and leaves the approval gate off",
      (env) => {
        expect(resolveGovernanceSeedMode(scope(), env, NOW)).toBe("permissive");
        expect(defaultApprovalGateEnabled(env)).toBe("false");
      },
    );
    test.each(["staging", "prod", "production"])(
      "%s seeds shadow and turns the approval gate on",
      (env) => {
        expect(resolveGovernanceSeedMode(scope(), env, NOW)).toBe("shadow");
        expect(defaultApprovalGateEnabled(env)).toBe("true");
      },
    );
  });

  describe("override", () => {
    test("env var wins over context", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "shadow";
      expect(
        resolveGovernanceSeedMode(
          scope({ governanceSeedMode: "strict" }),
          "dev",
          NOW,
        ),
      ).toBe("shadow");
    });
    test("context is honoured when the env var is unset", () => {
      expect(
        resolveGovernanceSeedMode(
          scope({ governanceSeedMode: "strict" }),
          "dev",
          NOW,
        ),
      ).toBe("strict");
    });
    test("a non-production environment may seed any mode without acknowledgement", () => {
      for (const mode of ["permissive", "shadow", "strict"]) {
        process.env[GOVERNANCE_SEED_MODE_ENV] = mode;
        expect(resolveGovernanceSeedMode(scope(), "dev", NOW)).toBe(mode);
      }
    });
    test("an unknown value is refused and names the allowed values", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "Strict ";
      expect(() => resolveGovernanceSeedMode(scope(), "dev", NOW)).toThrow(
        /GOVERNANCE_SEED_MODE.*permissive, shadow, strict/s,
      );
    });
    test("an empty value is treated as unset", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "";
      expect(resolveGovernanceSeedMode(scope(), "prod", NOW)).toBe("shadow");
    });
  });

  describe("production-like environments", () => {
    test("seeding strict is refused: production flips to strict through shadow", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "strict";
      expect(() => resolveGovernanceSeedMode(scope(), "prod", NOW)).toThrow(
        /strict.*shadow.*setGovernanceMode/s,
      );
    });
    test("seeding shadow explicitly is fine", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "shadow";
      expect(resolveGovernanceSeedMode(scope(), "staging", NOW)).toBe("shadow");
    });
    test("seeding permissive without an acknowledgement is refused", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
      expect(() => resolveGovernanceSeedMode(scope(), "prod", NOW)).toThrow(
        /GOVERNANCE_PERMISSIVE_ACK_UNTIL/,
      );
    });
    test("a future ISO acknowledgement allows permissive", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
      process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = "2027-01-15T00:00:00Z";
      expect(resolveGovernanceSeedMode(scope(), "prod", NOW)).toBe(
        "permissive",
      );
    });
    test("the acknowledgement may come from context", () => {
      expect(
        resolveGovernanceSeedMode(
          scope({
            governanceSeedMode: "permissive",
            governancePermissiveAckUntil: "2027-01-15",
          }),
          "staging",
          NOW,
        ),
      ).toBe("permissive");
    });
    test("an expired acknowledgement is refused and says it expired", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
      process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = "2026-12-03T23:59:59Z";
      expect(() => resolveGovernanceSeedMode(scope(), "prod", NOW)).toThrow(
        /expired/,
      );
    });
    test("a date-only acknowledgement holds through the end of that UTC day", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
      process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = "2026-12-04";
      expect(
        resolveGovernanceSeedMode(
          scope(),
          "prod",
          new Date("2026-12-04T23:59:00Z"),
        ),
      ).toBe("permissive");
      expect(() =>
        resolveGovernanceSeedMode(
          scope(),
          "prod",
          new Date("2026-12-05T00:00:01Z"),
        ),
      ).toThrow(/expired/);
    });
    test.each(["soon", "2026-13-45", "12/31/2027", "1", "2027"])(
      "a malformed acknowledgement %p is refused, never read as a date",
      (value) => {
        process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
        process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = value;
        expect(() => resolveGovernanceSeedMode(scope(), "prod", NOW)).toThrow(
          /not an ISO date/,
        );
      },
    );
    test("an acknowledgement does not change a shadow seed", () => {
      process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = "2027-01-15";
      expect(resolveGovernanceSeedMode(scope(), "prod", NOW)).toBe("shadow");
    });
    test("an acknowledgement in a non-production environment is not validated", () => {
      process.env[GOVERNANCE_SEED_MODE_ENV] = "permissive";
      process.env[GOVERNANCE_PERMISSIVE_ACK_ENV] = "not a date";
      expect(resolveGovernanceSeedMode(scope(), "dev", NOW)).toBe("permissive");
    });
  });
});
