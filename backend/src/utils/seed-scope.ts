/**
 * seed-scope.ts — the all-organisations release scope belongs to the seeder
 * (CIT-744).
 *
 * The seeded system agents (the fabricator, the demo agents, the smoke fixture)
 * belong to no tenant: their rows carry the all-organisations sentinel as
 * `orgId`. So that a strict release gate can still dispatch them, the seeder
 * (`arbiter/seedConfig/seed_release.py`) writes a release and a pointer for each
 * under that sentinel at deploy, and dispatch falls back to that scope for those
 * agents alone (`arbiter/governance/release_resolution.py`).
 *
 * Nobody else writes it. A caller whose organisation is the sentinel must
 * never cut a release, promote a pointer or start a canary there, and the two
 * write choke points (`release-store.ts`, `environment-release-pointer-store.ts`)
 * refuse the scope for every writer, including the automated rollback path.
 * Reaching the scope as a caller also requires a `custom:organization` claim
 * equal to the sentinel; that is closed at the source too
 * (`createOrganization`, `assertOrgNameExists`, the pre-token trigger).
 */
import { ALL_ORGS } from "./org-constants";

/** The organisation value under which the seeder writes seed releases and
 * pointers. The same string as `ALL_ORGS`. */
export const SEED_SCOPE_ORG_ID: string = ALL_ORGS;

/** True for the exact sentinel; false for anything else, including a blank. */
export function isSeedScope(orgId: string | null | undefined): boolean {
  return orgId === SEED_SCOPE_ORG_ID;
}

/**
 * Refuses the all-organisations scope. `operation` names what was attempted,
 * for the error message only.
 */
export function assertNotSeedScope(
  orgId: string | null | undefined,
  operation: string,
): void {
  if (isSeedScope(orgId)) {
    throw new Error(
      `SecurityError: cannot ${operation} under the all-organisations scope; ` +
        "that scope is written only by the seeder at deploy",
    );
  }
}
