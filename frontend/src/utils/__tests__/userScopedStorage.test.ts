/**
 * userScopedStorage — key-building and sign-out clearing conventions.
 */
import {
  RUN_INPUT_PREFIX,
  WORKFLOW_AUTOSAVE_PREFIX,
  WORKFLOW_OFFLINE_PREFIX,
  runInputStorageKey,
  workflowAutosaveStorageKey,
  workflowOfflineStorageKey,
  clearSignedOutUserStorage,
} from '../userScopedStorage';

describe('userScopedStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('builds a run-input key scoped by both user and workflow', () => {
    expect(runInputStorageKey('user-a', 'wf-1')).toBe('citadel:run-input:user-a:wf-1');
  });

  it('builds distinct run-input keys for two different users on the same workflow', () => {
    const keyA = runInputStorageKey('user-a', 'wf-1');
    const keyB = runInputStorageKey('user-b', 'wf-1');
    expect(keyA).not.toBe(keyB);
  });

  it('builds a workflow-autosave key scoped by user', () => {
    expect(workflowAutosaveStorageKey('user-a')).toBe('workflow-autosave:user-a');
  });

  it('builds distinct autosave keys for two different users', () => {
    expect(workflowAutosaveStorageKey('user-a')).not.toBe(workflowAutosaveStorageKey('user-b'));
  });

  it('clearSignedOutUserStorage removes every citadel:run-input:* and workflow-autosave:* key', () => {
    localStorage.setItem(runInputStorageKey('user-a', 'wf-1'), '{"a":1}');
    localStorage.setItem(runInputStorageKey('user-b', 'wf-2'), '{"b":2}');
    localStorage.setItem(workflowAutosaveStorageKey('user-a'), '{"nodes":[]}');
    localStorage.setItem('unrelated-key', 'keep-me');

    clearSignedOutUserStorage();

    expect(localStorage.getItem(runInputStorageKey('user-a', 'wf-1'))).toBeNull();
    expect(localStorage.getItem(runInputStorageKey('user-b', 'wf-2'))).toBeNull();
    expect(localStorage.getItem(workflowAutosaveStorageKey('user-a'))).toBeNull();
    expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
  });

  it('is a no-op when there is nothing under either prefix', () => {
    localStorage.setItem('unrelated-key', 'keep-me');
    expect(() => clearSignedOutUserStorage()).not.toThrow();
    expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
  });

  it('prefix constants match the key builders', () => {
    expect(runInputStorageKey('u', 'w').startsWith(RUN_INPUT_PREFIX)).toBe(true);
    expect(workflowAutosaveStorageKey('u').startsWith(WORKFLOW_AUTOSAVE_PREFIX)).toBe(true);
  });

  // CIT-590: useWorkflowPersistence's offline fallback is keyed by workflowId
  // alone and replays on the next `online` event. If sign-out leaves it behind,
  // the next user on this browser replays the previous user's draft.
  describe('offline workflow cache (CIT-590)', () => {
    it('builds the offline key from the workflow id under the offline prefix', () => {
      expect(workflowOfflineStorageKey('wf-1')).toBe('workflow-wf-1');
      expect(workflowOfflineStorageKey('wf-1').startsWith(WORKFLOW_OFFLINE_PREFIX)).toBe(true);
    });

    it('clearSignedOutUserStorage removes every offline workflow draft', () => {
      localStorage.setItem(
        workflowOfflineStorageKey('wf-1'),
        JSON.stringify({ workflowId: 'wf-1', version: 3, definition: '{"nodes":["secret"]}' })
      );
      localStorage.setItem(workflowOfflineStorageKey('wf-2'), '{"workflowId":"wf-2"}');
      localStorage.setItem('unrelated-key', 'keep-me');

      clearSignedOutUserStorage();

      expect(localStorage.getItem(workflowOfflineStorageKey('wf-1'))).toBeNull();
      expect(localStorage.getItem(workflowOfflineStorageKey('wf-2'))).toBeNull();
      expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
    });

    it('does not remove keys that merely contain "workflow" without the prefix', () => {
      localStorage.setItem('my-workflow-prefs', 'keep-me');
      localStorage.setItem('workflows-view', 'keep-me-too');

      clearSignedOutUserStorage();

      expect(localStorage.getItem('my-workflow-prefs')).toBe('keep-me');
      expect(localStorage.getItem('workflows-view')).toBe('keep-me-too');
    });
  });
});
