/**
 * userScopedStorage — shared localStorage key conventions for data that must
 * never leak between two signed-in users on the same browser profile.
 *
 * Three features remember state in localStorage:
 *   - RunWorkflowDialog's "remember last run input" (citadel:run-input:<userId>:<workflowId>)
 *   - AgentBlueprints' canvas autosave draft (workflow-autosave:<userId>)
 *   - useWorkflowPersistence's offline save fallback (workflow-<workflowId>)
 *
 * The first two namespace their key with the signed-in user's id (Cognito sub,
 * surfaced as OrganizationContext's currentUser.userId). The offline fallback
 * is keyed by workflowId alone and is replayed on the next `online` event, so
 * it is not user-scoped; it is cleared on sign-out instead (CIT-590).
 * clearSignedOutUserStorage() is called from the sign-out handler to remove
 * every key under these prefixes so a subsequent user on the same browser never
 * sees, or replays, a prior user's remembered input or draft.
 */

export const RUN_INPUT_PREFIX = 'citadel:run-input:';
export const WORKFLOW_AUTOSAVE_PREFIX = 'workflow-autosave:';
export const WORKFLOW_OFFLINE_PREFIX = 'workflow-';

/** Build the per-user, per-workflow key for RunWorkflowDialog's remembered input. */
export function runInputStorageKey(userId: string, workflowId: string): string {
  return `${RUN_INPUT_PREFIX}${userId}:${workflowId}`;
}

/** Build the per-user key for AgentBlueprints' canvas autosave draft. */
export function workflowAutosaveStorageKey(userId: string): string {
  return `${WORKFLOW_AUTOSAVE_PREFIX}${userId}`;
}

/** Build the key under which useWorkflowPersistence parks an unsaved (offline) update. */
export function workflowOfflineStorageKey(workflowId: string): string {
  return `${WORKFLOW_OFFLINE_PREFIX}${workflowId}`;
}

/**
 * Remove every localStorage entry under a user-bound prefix. Call on
 * sign-out so a different user signing in on the same browser never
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
          key.startsWith(WORKFLOW_OFFLINE_PREFIX))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    // localStorage unavailable — nothing to clear.
  }
}
