/**
 * Single project-access predicate shared by every "may this caller touch this
 * project" gate (project-access, project-org-access, project-resolver).
 *
 * The project's organization is the tenant boundary. When a project carries an
 * organization, only a caller currently in that organization may access it;
 * being the recorded owner is not enough, because an owner who has since moved
 * to another organization must not keep access to the old tenant's project.
 * Only a legacy project with no organization falls back to owner-only access.
 */
export function projectAccessAllowed(
  project: { owner?: unknown; organization?: unknown },
  userId: string,
  callerOrg: string | null | undefined,
): boolean {
  const projectOrg =
    typeof project.organization === "string" && project.organization.length > 0
      ? project.organization
      : undefined;
  if (projectOrg) {
    return !!callerOrg && projectOrg === callerOrg;
  }
  return !!userId && project.owner === userId;
}
