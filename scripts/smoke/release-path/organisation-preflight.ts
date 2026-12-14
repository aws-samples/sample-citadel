/**
 * organisation-preflight.ts — stops the harness, before it calls AppSync or
 * writes anything, when the fixture organisation has no name reservation
 * (CIT-805).
 *
 * Why: the fixture user's membership row was once written directly, so the
 * fixture organisation had users and a project but no organisation item and no
 * `NAME#` reservation. The harness then ran, while `assignUserRole` and
 * `adminCreateUser` refuse the name as "does not exist" and the organisation
 * drop-down does not offer it. The documented path is `createOrganization`
 * first, `assignUserRole` second (RUNBOOK.md, step 1b). This check reads the
 * reservation `createOrganization` writes and stops, naming that mutation,
 * when it is absent. It only reads: the harness never creates an organisation.
 *
 * assertFixtureOrganisationExists decides the way the backend's
 * assertOrgNameExists (backend/src/utils/org-name.ts) does: no item is refused,
 * a `name_tombstone` is refused, anything else passes. The harness is a
 * separate package and cannot import the backend, so
 * backend/test/release-smoke-harness-record-id.test.ts compares the two on the
 * same rows.
 */
import { getOrganisationItem } from "./organisation-ddb";
import { readRequiredEnv } from "./env";

/** The key of the name reservation (orgNameReservationKey in the backend). */
export function reservationKey(name: string): string {
  return `NAME#${name}`;
}

function errorName(err: unknown): string {
  return err instanceof Error && err.name ? err.name : "unknown error";
}

export async function assertFixtureOrganisationExists(
  name: string,
): Promise<void> {
  let item: Record<string, unknown> | undefined;
  try {
    item = await getOrganisationItem(
      readRequiredEnv("ORGANIZATIONS_TABLE"),
      readRequiredEnv("AWS_REGION"),
      reservationKey(name),
    );
  } catch (err) {
    // The SDK message can hold the caller's ARN and account id: name only the
    // error class, never its text.
    throw new Error(
      `Prerequisite check failed: the name reservation of organisation ${name} ` +
        `could not be read from ORGANIZATIONS_TABLE (${errorName(err)}). The ` +
        `AWS profile needs dynamodb:GetItem on that table. Nothing was written.`,
    );
  }

  if (!item) {
    throw new Error(
      `Prerequisite missing: organisation ${name} has no name reservation, so ` +
        `the product does not know it: assignUserRole and adminCreateUser ` +
        `refuse the name and the organisation list does not offer it. This ` +
        `harness never creates an organisation. A platform admin creates it ` +
        `once with createOrganization(input: { name: "${name}" }): see ` +
        `scripts/smoke/release-path/RUNBOOK.md ("One-time operator setup", ` +
        `step 1b). Nothing was written.`,
    );
  }
  if (item.itemType === "name_tombstone") {
    throw new Error(
      `Prerequisite not met: organisation ${name} was deleted, and a deleted ` +
        `organisation's name cannot be reused, so createOrganization would ` +
        `refuse it too. The fixture needs another organisation name: see ` +
        `scripts/smoke/release-path/RUNBOOK.md ("One-time operator setup", ` +
        `step 1b). Nothing was written.`,
    );
  }
}
