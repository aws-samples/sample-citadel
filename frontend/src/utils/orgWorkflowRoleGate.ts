/**
 * Role gate for organisation-level workflow actions (run, cancel, resume,
 * unpublish).
 *
 * The backend write gate (backend/src/utils/write-gate.ts) requires the
 * registry:update permission for these actions on a workflow that has no app.
 * backend/src/utils/auth.ts grants that permission to the architect role, and
 * the admin role holds every permission. This helper mirrors that decision so
 * the UI can disable the actions up front. The server stays the authority.
 */

/** Roles that hold registry:update (architect explicitly, admin by bypass). */
const ORG_LEVEL_WORKFLOW_ACTION_ROLES: readonly string[] = [
  "architect",
  "admin",
];

export const ORG_LEVEL_WORKFLOW_ACTION_DISABLED_MESSAGE =
  "Organisation-level workflows can be run by architects and admins";

export const ORG_LEVEL_WORKFLOW_UNPUBLISH_DISABLED_MESSAGE =
  "Organisation-level workflows can be unpublished by architects and admins";

/**
 * Whether the roles hold registry:update. Named for Run, the first action it
 * gated; unpublishing an organisation-level workflow needs the same grant.
 */
export function canRunOrgLevelWorkflow(
  roles: readonly string[] | null | undefined,
): boolean {
  if (!roles) return false;
  return roles.some((role) => ORG_LEVEL_WORKFLOW_ACTION_ROLES.includes(role));
}

/** A workflow with no owning app is organisation-level. */
export function isOrgLevelWorkflow(appId: string | null | undefined): boolean {
  return !appId;
}
