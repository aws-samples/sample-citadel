/**
 * CIT-456 guard: every AWS datastore adapter in the registry must run the
 * ownership preflight before the resolver mints a tenant-assumable role.
 * A new AWS adapter that omits `preflight` lets a tenant name any resource
 * (or, with a missing identifier, every resource) in the platform account.
 *
 * Only adapters that do not touch the platform's AWS account are exempt.
 */
import * as fs from "fs";
import * as path from "path";
import { getAdapter } from "../src/lambda/adapters/registry";

const REGISTRY = path.resolve(__dirname, "../src/lambda/adapters/registry.ts");

/** Non-AWS (customer-managed endpoint) adapters: no platform-account resource. */
const EXEMPT = new Set([
  "SNOWFLAKE",
  "DATABRICKS",
  "EXTERNAL_POSTGRESQL",
  "EXTERNAL_MYSQL",
  "EXTERNAL_MONGODB",
  "EXTERNAL_ELASTICSEARCH",
  "EXTERNAL_REDIS",
  "EXTERNAL_API",
]);

const registeredTypes = Array.from(
  fs
    .readFileSync(REGISTRY, "utf-8")
    .matchAll(/^\s{2}([A-Z][A-Z0-9_]+):\s*new\s/gm),
  (m) => m[1],
);

describe("datastore adapter preflight coverage (CIT-456)", () => {
  it("finds the registered types", () => {
    expect(registeredTypes.length).toBeGreaterThanOrEqual(26);
    expect(registeredTypes).toContain("AURORA_POSTGRESQL");
    expect(registeredTypes).toContain("NEPTUNE");
  });

  it.each(registeredTypes.filter((t) => !EXEMPT.has(t)))(
    "%s defines an ownership preflight",
    (type) => {
      expect(typeof getAdapter(type).preflight).toBe("function");
    },
  );

  it.each(registeredTypes.filter((t) => EXEMPT.has(t)))(
    "%s is a documented non-AWS exemption",
    (type) => {
      expect(getAdapter(type).spec.provider).not.toBe("Amazon Web Services");
    },
  );
});
