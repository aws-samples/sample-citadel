/**
 * The per-organisation allowlist of cross-account target roles (CIT-573,
 * CIT-651).
 *
 * The allowlist exempts EXACT role ARNs from the trust-policy inspection. It
 * used to hold whole 12-digit accounts (CIT-573 slice 1), which exempted every
 * role in a listed account, including roles added later. Account entries that
 * are still stored exempt nothing: the guard ignores them and logs a count.
 *
 * Dependency-free on purpose: the organisation resolver writes the list and the
 * trust guard reads it, and the resolver must not pull the guard's AWS clients.
 */

/** Attribute on the organisation row that holds the registered role ARNs. */
export const TRUSTED_ROLE_ARNS_ATTRIBUTE = "trustedCrossAccountRoleArns";

/** Most role ARNs one organisation may register. */
export const MAX_TRUSTED_ROLE_ARNS = 50;

/**
 * Attribute that held allowlisted account ids before CIT-651. Read for the
 * "no longer in effect" display and the ignored-entries warning only; nothing
 * writes it any more, and nothing treats it as an exemption.
 */
export const TRUSTED_ACCOUNTS_ATTRIBUTE = "trustedCrossAccountIds";

/** @deprecated Account entries exempt nothing (CIT-651); kept for the read path. */
export const MAX_TRUSTED_ACCOUNTS = 50;

/** One IAM name or path segment: the IAM character set, no wildcard. */
const IAM_SEGMENT = "[A-Za-z0-9+=,._@-]+";

/**
 * arn:<partition>:iam::<12 digits>:role/<optional path>/<name>
 * Capture 1: the path (with its trailing slash, may be empty). Capture 2: the
 * role name. The class excludes `*` and `?`, so no wildcard can match.
 */
const ROLE_ARN_PATTERN = new RegExp(
  `^arn:aws(?:-[a-z]+)*:iam::\\d{12}:role/((?:${IAM_SEGMENT}/)*)(${IAM_SEGMENT})$`,
);

const MAX_ROLE_NAME_LENGTH = 64;
// IAM allows a 512-character path including both slashes; the captured path
// carries only the trailing one.
const MAX_ROLE_PATH_LENGTH = 511;

/**
 * True for a full IAM role ARN that can be registered: exact partition,
 * 12-digit account, `role/` resource, IAM-legal path and name, no wildcard.
 * The match is on the string, so it never trims or normalises its input.
 */
export function isRegistrableRoleArn(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ROLE_ARN_PATTERN.exec(value);
  if (!match) return false;
  const path = match[1];
  const name = match[2];
  if (name.length > MAX_ROLE_NAME_LENGTH) return false;
  if (path.length > MAX_ROLE_PATH_LENGTH) return false;
  // A segment made only of dots ("." or "..") is a traversal shape, not a name.
  const segments = [...path.split("/").filter((s) => s !== ""), name];
  return !segments.some((s) => /^\.+$/.test(s));
}

/** Normalise stored or submitted role ARNs: valid only, unique, sorted. */
export function normalizeRoleArns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isRegistrableRoleArn))].sort();
}

/** Normalise stored account ids: 12 digits, unique, sorted. */
export function normalizeAccountIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter(
    (v): v is string => typeof v === "string" && /^\d{12}$/.test(v),
  );
  return [...new Set(ids)].sort();
}
