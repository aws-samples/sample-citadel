/**
 * userScopedStorage — shared localStorage key conventions for data that must
 * never leak between two signed-in users on the same browser profile.
 *
 * Three features remember state in localStorage:
 *   - RunWorkflowDialog's "remember last run input" (citadel:run-input:<userId>:<workflowId>)
 *   - AgentBlueprints' canvas autosave draft (workflow-autosave:<userId>)
 *   - useWorkflowPersistence's offline save fallback
 *     (workflow-offline:<userId>:<organization>:<workflowId>)
 *   - DesignAssessmentForm's unsubmitted draft
 *     (citadel:design-assessment-draft:<userId>:<projectId>)
 *
 * Every key namespaces itself with the signed-in user's id (Cognito sub,
 * surfaced as OrganizationContext's currentUser.userId); the offline draft is
 * also scoped by the user's organisation (CIT-602). Scoping alone is not
 * enough, because a draft is replayed to the API on the next `online` event,
 * so the keys are also cleared whenever the session ends: on explicit
 * sign-out, on session expiry, and when a different user signs in
 * (claimStorageForUser). Before CIT-602 the offline key was `workflow-<id>`
 * with no user; clearSignedOutUserStorage() still removes that legacy shape.
 */

export const RUN_INPUT_PREFIX = 'citadel:run-input:';
export const WORKFLOW_AUTOSAVE_PREFIX = 'workflow-autosave:';
export const WORKFLOW_OFFLINE_PREFIX = 'workflow-offline:';
export const DESIGN_ASSESSMENT_DRAFT_PREFIX = 'citadel:design-assessment-draft:';
/** Pre-CIT-602 offline key prefix (`workflow-<workflowId>`); cleared, never written. */
export const LEGACY_WORKFLOW_OFFLINE_PREFIX = 'workflow-';
/** Records which user the user-bound keys above belong to. Not itself user data. */
export const STORAGE_OWNER_KEY = 'citadel:storage-owner';

/** Who a parked draft belongs to. */
export interface DraftScope {
  userId: string;
  organization?: string | null;
}

/** Build the per-user, per-workflow key for RunWorkflowDialog's remembered input. */
export function runInputStorageKey(userId: string, workflowId: string): string {
  return `${RUN_INPUT_PREFIX}${userId}:${workflowId}`;
}

/** Build the per-user key for AgentBlueprints' canvas autosave draft. */
export function workflowAutosaveStorageKey(userId: string): string {
  return `${WORKFLOW_AUTOSAVE_PREFIX}${userId}`;
}

/**
 * Build the key under which useWorkflowPersistence parks an unsaved (offline)
 * update. Scoped by the user's sub and organisation so another user on the
 * same browser can neither read nor replay it. Segments are URI-encoded so a
 * ':' inside an organisation name cannot shift the segment boundaries.
 */
export function workflowOfflineStorageKey(scope: DraftScope, workflowId: string): string {
  const org = scope.organization ? scope.organization : '_none';
  return (
    `${WORKFLOW_OFFLINE_PREFIX}${encodeURIComponent(scope.userId)}:` +
    `${encodeURIComponent(org)}:${encodeURIComponent(workflowId)}`
  );
}

/**
 * Build the key for a design-assessment form draft (CIT-735), one per user and
 * Project. Segments are URI-encoded so a ':' cannot shift the boundaries.
 */
export function designAssessmentDraftKey(userId: string, projectId: string): string {
  return `${DESIGN_ASSESSMENT_DRAFT_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(projectId)}`;
}

/**
 * Remove every localStorage entry under a user-bound prefix. Call on
 * sign-out, session expiry, and user change so a different user signing in on the same browser never
 * restores the previous user's remembered run input or canvas draft, and
 * never replays their parked offline workflow update.
 */
export function clearSignedOutUserStorage(): void {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith(RUN_INPUT_PREFIX) ||
          key.startsWith(WORKFLOW_AUTOSAVE_PREFIX) ||
          key.startsWith(WORKFLOW_OFFLINE_PREFIX) ||
          key.startsWith(DESIGN_ASSESSMENT_DRAFT_PREFIX) ||
          key.startsWith(LEGACY_WORKFLOW_OFFLINE_PREFIX))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
    localStorage.removeItem(STORAGE_OWNER_KEY);
  } catch {
    // localStorage unavailable — nothing to clear.
  }
}

/**
 * Record `userId` as the owner of the user-bound keys. If a different user
 * owned them, clear everything first. Returns true when a clear happened.
 * Call each time a signed-in profile loads, so a user change that happens
 * while the app is closed (or without an explicit sign-out) still drops the
 * previous user's drafts.
 */
export function claimStorageForUser(userId: string): boolean {
  try {
    const owner = localStorage.getItem(STORAGE_OWNER_KEY);
    let cleared = false;
    if (owner !== null && owner !== userId) {
      clearSignedOutUserStorage();
      cleared = true;
    }
    localStorage.setItem(STORAGE_OWNER_KEY, userId);
    return cleared;
  } catch {
    // localStorage unavailable — nothing to claim.
    return false;
  }
}
