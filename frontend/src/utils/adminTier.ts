/**
 * Admin-tier helpers for the org-admin role (CIT-567 slice 2, ADR 0003).
 *
 * `admin` is the platform tier. `org-admin` administers its own organisation
 * only. The backend (`backend/src/utils/auth.ts`, `isAdminTierRole`) refuses an
 * org-admin any grant, removal or change that touches either role, and refuses
 * a role change on oneself. This module mirrors that decision so the UI can
 * disable those actions up front. The server stays the authority.
 */

export const PLATFORM_ADMIN_ROLE = "admin";
export const ORG_ADMIN_ROLE = "org-admin";

/** Roles at or above the organisation-administrator tier. */
const ADMIN_TIER_ROLES: readonly string[] = [
  PLATFORM_ADMIN_ROLE,
  ORG_ADMIN_ROLE,
];

export const ADMIN_TIER_TARGET_MESSAGE =
  "Only a platform administrator can change an admin or org-admin";

export const OWN_ROLE_LOCKED_MESSAGE = "You cannot change your own role";

/** Shown instead of the backend text, which must not reveal the target's organisation. */
export const ACCESS_DENIED_MESSAGE =
  "Access denied. You can only manage users in your own organization.";

/** True when `role` is `admin` or `org-admin`. */
export function isAdminTierRole(role: string | null | undefined): boolean {
  return typeof role === "string" && ADMIN_TIER_ROLES.includes(role);
}

/** The roles an org-admin may grant: everything below the admin tier. */
export function assignableRolesForOrgAdmin(roles: readonly string[]): string[] {
  return roles.filter((role) => !isAdminTierRole(role));
}

/**
 * The text of the backend's cross-organisation refusal (`CrossOrgAccessError`,
 * message "Access denied"). Matched on the message because AppSync returns
 * only the text.
 */
export function isAccessDeniedMessage(
  message: string | null | undefined,
): boolean {
  return (
    typeof message === "string" &&
    /access denied|CrossOrgAccessError/i.test(message)
  );
}

/** "project_manager" -> "Project Manager", "org-admin" -> "Org Admin". */
export function formatRoleLabel(role: string): string {
  return role
    .split(/[_-]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}
