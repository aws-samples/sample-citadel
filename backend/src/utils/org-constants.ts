/**
 * org-constants.ts — single source of truth for the "All Organizations"
 * system-shared sentinel used across registry read paths (PR-3, Continuum
 * CRITICAL: blank orgId was being treated as a cross-tenant wildcard).
 *
 * `ALL_ORGS` is the ONLY value that marks a record as intentionally shared
 * across every tenant. A blank, absent, or `orgUnknown` orgId is never a
 * wildcard — it fails closed. There is no backward-compatible empty-string
 * alias: callers that previously relied on `orgId === ""` meaning
 * "system-shared" must be migrated (via the backfill script) to stamp
 * `ALL_ORGS` explicitly BEFORE this change is deployed.
 *
 * Mirrors the Python-side contract in
 * `arbiter/common/tenant_guard.py` (`ALL_ORGS` / `_is_system_org`), which
 * this module brings the TypeScript read side into parity with. See
 * `org-constants.parity.test.ts` for the cross-language assertion.
 */

export const ALL_ORGS = "All Organizations";

/**
 * Whether `v` is the explicit system-shared sentinel. Returns `false` for
 * `undefined` and for the empty string — both fail closed, never a
 * wildcard. The only true value is the exact `ALL_ORGS` sentinel.
 */
export function isSystemOrg(v: string | undefined): boolean {
  return v === ALL_ORGS;
}

/**
 * The organisation that owns the shared seeded records (blueprints, eval
 * suites, adversarial packs). Records whose `orgId` is this value are readable
 * and runnable by every organisation; it is a record owner, never a name a
 * user's organisation may take (CIT-880).
 */
export const SYSTEM_ORG = "system";

/**
 * The one list of organisation names that no organisation may take and no
 * user's `custom:organization` claim may carry (CIT-744, CIT-880): the
 * all-organisations release scope and the owner of the shared records. Used at
 * create time (`assertOrgNameNotReserved`) and when the claim is derived
 * (`deriveOrgClaim`); the shared-record checks that read these as record
 * owners (`platform-admin-audit.ts`) use the same list.
 */
export const RESERVED_ORG_NAMES: readonly string[] = [ALL_ORGS, SYSTEM_ORG];

/**
 * Whether `name` reads as a reserved organisation name: compared after
 * trimming, collapsing inner whitespace and ignoring case, so a near-miss
 * spelling (" System ", "ALL  ORGANIZATIONS") cannot pass. A name that merely
 * contains the words ("All Organizations Inc", "system admin") is fine. Not a
 * string means false: the callers handle absent and malformed values
 * themselves.
 */
export function isReservedOrgName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const normalised = name.trim().replace(/\s+/g, " ").toLowerCase();
  return RESERVED_ORG_NAMES.some((r) => r.toLowerCase() === normalised);
}
