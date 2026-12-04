/**
 * The platform role stored on a UserOrgMembership row (CIT-551).
 *
 * The role is the name of the Cognito group the member holds. Every writer
 * that changes a member's groups (assignUserRole, removeUserRole) removes all
 * groups before it adds one, so a member holds one group in practice. A
 * member that somehow holds several resolves the way the admin user listing
 * does (user-management-resolver.ts getUser): `admin` wins, otherwise the
 * first group. The backfill script (scripts/backfill-membership-roles.ts)
 * keeps its own copy of this rule, because it imports no local module; a test
 * pins the two together.
 */
export function selectMembershipRole(
  groups: readonly string[],
): string | undefined {
  const names = groups.filter(
    (g): g is string => typeof g === "string" && g.length > 0,
  );
  return names.find((n) => n === "admin") ?? names[0];
}
