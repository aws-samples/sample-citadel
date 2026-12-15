import { useEffect, useMemo, useState } from 'react';
import { useOrganization } from '../contexts/OrganizationContext';
import { PLATFORM_ADMIN_ROLE } from '../utils/adminTier';
import { readOnlyReason } from '../utils/otherOrgReadOnly';

/**
 * Per-row read-only decision for the platform admin (CIT-657 PR 3).
 * `reasonFor(row orgId)` is the text to show when the row's writes must be
 * disabled, else null. `noMembership` is true for an admin whose token has no
 * organisation claim: every row is read-only and the page shows a notice.
 *
 * The claim comes from the context. When it could not be read (undefined) the
 * profile's organisation stands in, which is what the rest of the app uses.
 */
export function useOtherOrgReadOnly() {
  const { isAdmin, currentUser, organizationClaim } = useOrganization();
  const isPlatformAdmin =
    isAdmin === true || currentUser?.role === PLATFORM_ADMIN_ROLE;
  const organization =
    organizationClaim === undefined
      ? (currentUser?.organization ?? null)
      : organizationClaim;

  return useMemo(() => {
    const caller = {
      role: isPlatformAdmin ? PLATFORM_ADMIN_ROLE : currentUser?.role,
      organization,
    };
    return {
      isPlatformAdmin,
      organization,
      noMembership: isPlatformAdmin && !organization,
      reasonFor: (rowOrgId: string | null | undefined) =>
        readOnlyReason(caller, rowOrgId),
    };
  }, [isPlatformAdmin, organization, currentUser?.role]);
}

/**
 * Organisation of each row of a list the list query cannot name it for
 * (agents and tools: `orgId` is non-null in the schema but absent on unstamped
 * rows, so selecting it in the list query would null those rows). Fetched only
 * for an admin that has a claim. A failure leaves the map empty, so the rows
 * stay as they were.
 */
export function useRowOrgIds(
  load: () => Promise<Record<string, string>>,
  rows: unknown,
): Record<string, string> {
  const { isPlatformAdmin, noMembership } = useOtherOrgReadOnly();
  const enabled = isPlatformAdmin && !noMembership;
  const [orgIds, setOrgIds] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!enabled) {
      setOrgIds({});
      return;
    }
    let live = true;
    Promise.resolve()
      .then(load)
      .then((map) => {
        if (live) setOrgIds(map ?? {});
      })
      .catch((error) => {
        console.error('Failed to load row organisations:', error);
      });
    return () => {
      live = false;
    };
  }, [enabled, load, rows]);

  return orgIds;
}
