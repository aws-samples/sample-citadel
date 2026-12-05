/**
 * One shared answer to "is this a production-like environment?".
 *
 * Alarm delivery, alarm thresholds and the governance seed mode each used to
 * carry their own regex, and the three disagreed on `stage`, `preprod`,
 * `product-demo` and on case and whitespace. They all delegate here now.
 * Decision: docs/adr/0002-shared-environment-classifier.md.
 *
 * Rule, after `trim()` and `toLowerCase()`:
 *   - production: the name STARTS with one of the tokens `staging`, `stage`,
 *     `preprod`, `pre-prod`, `prod`, `production`, `prd`, and the token is
 *     followed by the end of the name, `-`, `_`, `.` or a digit
 *     (`prod`, `prod-eu`, `prod2`, `prd_us`, `staging.eu`, `PROD`).
 *   - ambiguous: the name starts with `prod`, `prd`, `stag` or
 *     `preprod`/`pre-prod` but is not token-anchored (`product-demo`,
 *     `prodeu`, `preproduction`, `stager`). It could be a misspelt
 *     production name or an unrelated dev name; guessing either way is
 *     unsafe, so the classifier throws and names the override.
 *   - development: everything else (`dev`, `test`, `devprod`, `dev-prod`,
 *     `nonprod-sandbox`, `reprod`, ``).
 *
 * `ENVIRONMENT_CLASS=production|development` overrides the rule for any
 * name, including an ambiguous one. It is read on every call, not at import,
 * so a test or a CDK run can set it late. Any other value throws.
 */

export type EnvironmentClass = "production" | "development";

/** Name of the override variable. */
export const ENVIRONMENT_CLASS_ENV = "ENVIRONMENT_CLASS";

/** Thrown for an ambiguous environment name or an invalid override. */
export class EnvironmentClassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvironmentClassError";
  }
}

const PRODUCTION_TOKEN =
  /^(?:staging|stage|preprod|pre-prod|production|prod|prd)(?=$|[-_.\d])/;
const PRODUCTION_LOOKING_PREFIX = /^(?:prod|prd|stag|pre-?prod)/;

function readOverride(
  env: Record<string, string | undefined>,
): EnvironmentClass | undefined {
  const raw = env[ENVIRONMENT_CLASS_ENV];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "") return undefined;
  if (value !== "production" && value !== "development") {
    throw new EnvironmentClassError(
      `Invalid ${ENVIRONMENT_CLASS_ENV} '${raw}'. Must be 'production' or 'development'.`,
    );
  }
  return value;
}

/**
 * Classify `name` as `production` or `development`.
 *
 * @throws EnvironmentClassError for an ambiguous name (set
 *   `ENVIRONMENT_CLASS=production|development` to resolve it) or an invalid
 *   `ENVIRONMENT_CLASS` value.
 */
export function classifyEnvironment(
  name: string,
  env: Record<string, string | undefined> = process.env,
): EnvironmentClass {
  const forced = readOverride(env);
  if (forced !== undefined) return forced;

  const normalised = name.trim().toLowerCase();
  if (PRODUCTION_TOKEN.test(normalised)) return "production";
  if (PRODUCTION_LOOKING_PREFIX.test(normalised)) {
    throw new EnvironmentClassError(
      `Ambiguous environment name '${name}': it starts like a production name ` +
        `(prod, prd, stag, preprod) but is not one. Set ` +
        `${ENVIRONMENT_CLASS_ENV}=production or ${ENVIRONMENT_CLASS_ENV}=development ` +
        `to say which it is.`,
    );
  }
  return "development";
}

/** True when `name` classifies as `production`. Throws like `classifyEnvironment`. */
export function isProductionLikeEnvironment(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return classifyEnvironment(name, env) === "production";
}
