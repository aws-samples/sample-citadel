/**
 * Role gate for submitting a Project's design assessment (CIT-735).
 *
 * The backend resolver requires the assessment:submit permission
 * (backend/src/utils/auth.ts): project_manager and architect hold it, and the
 * admin role holds every permission. This helper mirrors that decision so the
 * UI can disable the action up front. The server stays the authority.
 */

/** Roles that hold assessment:submit (project_manager and architect explicitly, admin by bypass). */
const DESIGN_ASSESSMENT_SUBMIT_ROLES: readonly string[] = [
  'architect',
  'project_manager',
  'admin',
];

export const DESIGN_ASSESSMENT_DISABLED_MESSAGE =
  'Ask an architect or project manager to complete the design assessment';

export function canSubmitDesignAssessment(
  roles: readonly string[] | null | undefined,
): boolean {
  if (!roles) return false;
  return roles.some((role) => DESIGN_ASSESSMENT_SUBMIT_ROLES.includes(role));
}
