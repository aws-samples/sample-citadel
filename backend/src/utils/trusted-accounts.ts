/**
 * The per-organisation allowlist of cross-account target accounts (CIT-573).
 *
 * Dependency-free on purpose: the organisation resolver writes the list and the
 * trust guard reads it, and the resolver must not pull the guard's AWS clients.
 */

/** Attribute on the organisation row that holds the allowlisted account ids. */
export const TRUSTED_ACCOUNTS_ATTRIBUTE = "trustedCrossAccountIds";

/** Most accounts one organisation may allowlist. */
export const MAX_TRUSTED_ACCOUNTS = 50;

/** Normalise stored or submitted account ids: 12 digits, unique, sorted. */
export function normalizeAccountIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter(
    (v): v is string => typeof v === "string" && /^\d{12}$/.test(v),
  );
  return [...new Set(ids)].sort();
}
