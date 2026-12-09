/**
 * Read-only rows for the platform admin (CIT-657 PR 3).
 *
 * The platform admin can see rows of every organisation. The owner's decision
 * is "read across, write home": its writes are being confined to its own
 * organisation by PRs 4 to 6 (backend). This module mirrors that decision so
 * the UI can disable a write on another organisation's row up front. The
 * server stays the authority.
 *
 * The caller's organisation is the `custom:organization` claim of its ID
 * token, which the pre-token-generation trigger mints only from a membership
 * row. It is not the Cognito attribute shown in the profile: the seeded admin
 * has the attribute and no membership row, hence no claim.
 */
import { PLATFORM_ADMIN_ROLE } from './adminTier';

export const OTHER_ORG_READ_ONLY_REASON =
  'Read-only: belongs to another organisation';

export const NO_MEMBERSHIP_REASON =
  'Read-only: your account has no organisation membership';

export const NO_MEMBERSHIP_NOTICE =
  'Your account has no organisation membership, so every row is read-only. An operator must assign a membership.';

/** Shared records (see TENANCY.md, Sentinels): not another organisation's data. */
const SHARED_ORGS: ReadonlySet<string> = new Set(['All Organizations', 'system']);

export interface ReadOnlyCaller {
  role?: string | null;
  /** The caller's organisation claim; null or empty when it has none. */
  organization?: string | null;
}

/**
 * Why a write on a row must be disabled for this caller, or null when it may
 * be offered. Only the platform admin is affected. A row without an
 * organisation, and the shared sentinels, are not another organisation's.
 */
export function readOnlyReason(
  caller: ReadOnlyCaller | null | undefined,
  rowOrgId: string | null | undefined,
): string | null {
  if (caller?.role !== PLATFORM_ADMIN_ROLE) return null;
  if (!caller.organization) return NO_MEMBERSHIP_REASON;
  if (!rowOrgId || SHARED_ORGS.has(rowOrgId)) return null;
  return rowOrgId === caller.organization ? null : OTHER_ORG_READ_ONLY_REASON;
}

/**
 * Props for a write control of a row: disabled, and described by the row's
 * ReadOnlyNote (`noteId`) so a screen reader reads the reason with it.
 */
export function readOnlyControlProps(
  reason: string | null | undefined,
  noteId: string,
): { disabled?: true; 'aria-describedby'?: string } {
  return reason ? { disabled: true, 'aria-describedby': noteId } : {};
}
