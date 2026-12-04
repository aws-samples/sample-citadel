/**
 * CIT-592 guard: the GraphQL `DataStoreType` enum is the only way a client can
 * name a data store type, so a registered adapter that is missing from it
 * cannot be created from the UI. Every adapter registered in the lambda
 * registry must be in the enum, and every frontend `DataStoreType` member must
 * be in the enum (AppSync rejects an unknown enum value with a 400).
 *
 * UNREACHABLE lists the registered types that have no client path yet. Remove
 * a type from it when the enum and the wizard gain it; add to it only with a
 * written reason.
 */
import * as fs from "fs";
import * as path from "path";

const SCHEMA = path.resolve(__dirname, "../src/schema/schema.graphql");
const REGISTRY = path.resolve(__dirname, "../src/lambda/adapters/registry.ts");
const FRONTEND_ENUM = path.resolve(
  __dirname,
  "../../frontend/src/services/datastoreService.ts",
);

/** Registered adapters with no GraphQL enum value or wizard entry yet. */
const UNREACHABLE = new Set(["S3_TABLES", "SAGEMAKER_LAKEHOUSE"]);

function schemaEnumValues(name: string): string[] {
  const sdl = fs.readFileSync(SCHEMA, "utf-8");
  const body = sdl.match(new RegExp(`^enum ${name} \\{([^}]*)\\}`, "m"));
  if (!body) throw new Error(`enum ${name} not found in schema.graphql`);
  return body[1]
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[A-Z][A-Z0-9_]*$/.test(l));
}

function frontendEnumValues(name: string): string[] {
  const src = fs.readFileSync(FRONTEND_ENUM, "utf-8");
  const body = src.match(new RegExp(`export enum ${name} \\{([^}]*)\\}`));
  if (!body) throw new Error(`enum ${name} not found in datastoreService.ts`);
  return Array.from(
    body[1].matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm),
    (m) => m[1],
  );
}

const registered = Array.from(
  fs
    .readFileSync(REGISTRY, "utf-8")
    .matchAll(/^\s{2}([A-Z][A-Z0-9_]+):\s*new\s/gm),
  (m) => m[1],
);
const schemaTypes = schemaEnumValues("DataStoreType");
const frontendTypes = frontendEnumValues("DataStoreType");

describe("DataStoreType enum parity (CIT-592)", () => {
  it("finds the registered, schema and frontend types", () => {
    expect(registered.length).toBeGreaterThanOrEqual(26);
    expect(schemaTypes).toContain("S3");
    expect(frontendTypes).toContain("S3");
  });

  it.each(registered.filter((t) => !UNREACHABLE.has(t)))(
    "registered adapter %s is in the GraphQL DataStoreType enum",
    (type) => {
      expect(schemaTypes).toContain(type);
    },
  );

  it.each(["SNOWFLAKE", "DATABRICKS"])(
    "%s is in the schema enum and the frontend enum",
    (type) => {
      expect(schemaTypes).toContain(type);
      expect(frontendTypes).toContain(type);
    },
  );

  it.each(frontendTypes)(
    "frontend DataStoreType.%s is in the GraphQL enum",
    (type) => {
      expect(schemaTypes).toContain(type);
    },
  );

  it("every UNREACHABLE entry is still registered and still missing from the enum", () => {
    for (const t of UNREACHABLE) {
      expect(registered).toContain(t);
      expect(schemaTypes).not.toContain(t);
    }
  });
});
