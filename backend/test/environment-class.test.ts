/**
 * CIT-614: the shared environment classifier (lib/environment-class.ts).
 *
 * One rule replaces three regexes that disagreed on `stage`, `preprod`,
 * `product-demo`, case and whitespace. Each branch of the token regex and of
 * the ambiguous-prefix regex has a positive and a near-miss assertion.
 */
import {
  classifyEnvironment,
  isProductionLikeEnvironment,
  EnvironmentClassError,
  ENVIRONMENT_CLASS_ENV,
} from "../lib/environment-class";

describe("classifyEnvironment", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ENVIRONMENT_CLASS_ENV];
    delete process.env[ENVIRONMENT_CLASS_ENV];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENVIRONMENT_CLASS_ENV];
    else process.env[ENVIRONMENT_CLASS_ENV] = saved;
  });

  test.each([
    "staging",
    "stage",
    "preprod",
    "pre-prod",
    "prod",
    "production",
    "prd",
    "prod-eu",
    "prod2",
    "prd-us",
    "PROD",
    " prod ",
    "staging-eu",
    "Staging",
    "stage1",
    "prod_eu",
    "prd.us",
    "preprod2",
    "pre-prod-eu",
    "production-eu",
  ])("%j is production", (name) => {
    expect(classifyEnvironment(name)).toBe("production");
    expect(isProductionLikeEnvironment(name)).toBe(true);
  });

  test.each([
    "dev",
    "test",
    "local",
    "sandbox",
    "ci",
    "alice",
    "devprod",
    "dev-prod",
    "pr-123",
    "perf",
    "reprod",
    "nonprod-sandbox",
    "pre",
    "qa",
    "",
  ])("%j is development", (name) => {
    expect(classifyEnvironment(name)).toBe("development");
    expect(isProductionLikeEnvironment(name)).toBe(false);
  });

  test.each([
    "product-demo",
    "product-demo-dev",
    "prodeu",
    "preproduction",
    "stager",
    "staged",
    "prds",
    "PRODUCT",
  ])("%j is ambiguous and throws naming ENVIRONMENT_CLASS", (name) => {
    expect(() => classifyEnvironment(name)).toThrow(EnvironmentClassError);
    expect(() => classifyEnvironment(name)).toThrow(
      /ENVIRONMENT_CLASS=production/,
    );
    expect(() => classifyEnvironment(name)).toThrow(
      /ENVIRONMENT_CLASS=development/,
    );
    expect(() => isProductionLikeEnvironment(name)).toThrow(
      EnvironmentClassError,
    );
  });

  test("the thrown error names the offending environment", () => {
    expect(() => classifyEnvironment("product-demo")).toThrow(/'product-demo'/);
  });

  describe("ENVIRONMENT_CLASS override", () => {
    test("=development makes an ambiguous name development", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "development";
      expect(classifyEnvironment("product-demo")).toBe("development");
      expect(isProductionLikeEnvironment("product-demo")).toBe(false);
    });

    test("=production makes an ambiguous name production", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "production";
      expect(classifyEnvironment("product-demo")).toBe("production");
      expect(isProductionLikeEnvironment("product-demo")).toBe(true);
    });

    test("the override wins over an unambiguous name too", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "development";
      expect(classifyEnvironment("prod")).toBe("development");
      process.env[ENVIRONMENT_CLASS_ENV] = "production";
      expect(classifyEnvironment("dev")).toBe("production");
    });

    test("=junk throws, even for a name that needs no override", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "junk";
      expect(() => classifyEnvironment("prod")).toThrow(EnvironmentClassError);
      expect(() => classifyEnvironment("dev")).toThrow(
        /Must be 'production' or 'development'/,
      );
    });

    test("an empty or blank value is treated as unset", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "";
      expect(classifyEnvironment("prod")).toBe("production");
      process.env[ENVIRONMENT_CLASS_ENV] = "   ";
      expect(() => classifyEnvironment("product-demo")).toThrow(
        EnvironmentClassError,
      );
    });

    test("surrounding whitespace in the value is tolerated", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = " production ";
      expect(classifyEnvironment("product-demo")).toBe("production");
    });

    test("is read on every call, not at import", () => {
      expect(() => classifyEnvironment("product-demo")).toThrow(
        EnvironmentClassError,
      );
      process.env[ENVIRONMENT_CLASS_ENV] = "development";
      expect(classifyEnvironment("product-demo")).toBe("development");
      delete process.env[ENVIRONMENT_CLASS_ENV];
      expect(() => classifyEnvironment("product-demo")).toThrow(
        EnvironmentClassError,
      );
    });

    test("an explicit env map takes precedence over process.env", () => {
      process.env[ENVIRONMENT_CLASS_ENV] = "production";
      expect(
        classifyEnvironment("product-demo", {
          [ENVIRONMENT_CLASS_ENV]: "development",
        }),
      ).toBe("development");
    });
  });
});
