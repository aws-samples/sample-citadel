/**
 * The platform role stored on a UserOrgMembership row (CIT-551).
 *
 * The role is the name of the Cognito group the member holds. Every writer
 * that changes a member's groups (assignUserRole, removeUserRole) removes all
 * groups before it adds one, so a member holds one group in practice. A
 * member that somehow holds several resolves the way the admin user listing
 * does (user-management-resolver.ts getUser): `admin` wins, then `org-admin`
 * (CIT-567), otherwise the first group. The backfill script (scripts/backfill-membership-roles.ts)
 * keeps its own copy of this rule, because it imports no local module; a test
 * pins the two together.
 */
export function selectMembershipRole(
  groups: readonly string[],
): string | undefined {
  const names = groups.filter(
    (g): g is string => typeof g === "string" && g.length > 0,
  );
  return (
    names.find((n) => n === "admin") ??
    names.find((n) => n === "org-admin") ??
    names[0]
  );
}

/**
 * The platform roles: the Cognito groups of the user pool, which are the whole
 * role universe (an admin is a member of `admin`; `AdminAddUserToGroup` can
 * only target a group that exists). Kept here, dependency free, so the user
 * management resolver can validate a requested role without importing the
 * write gate. A test pins it to the write gate's `PLATFORM_ROLES`; the
 * single-global-admin tripwire pins the CDK group set.
 */
export const PLATFORM_ROLE_NAMES = [
  "admin",
  "org-admin",
  "project_manager",
  "architect",
  "developer",
] as const;

export type PlatformRoleName = (typeof PLATFORM_ROLE_NAMES)[number];

/** Exact match: no case folding, trimming or org-qualified variants. */
export function isPlatformRole(role: unknown): role is PlatformRoleName {
  return (
    typeof role === "string" &&
    (PLATFORM_ROLE_NAMES as readonly string[]).includes(role)
  );
}
