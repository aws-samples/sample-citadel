/**
 * userScopedStorage — key-building and sign-out clearing conventions.
 */
import {
  RUN_INPUT_PREFIX,
  WORKFLOW_AUTOSAVE_PREFIX,
  WORKFLOW_OFFLINE_PREFIX,
  DESIGN_ASSESSMENT_DRAFT_PREFIX,
  LEGACY_WORKFLOW_OFFLINE_PREFIX,
  STORAGE_OWNER_KEY,
  claimStorageForUser,
  runInputStorageKey,
  designAssessmentDraftKey,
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

  // CIT-590 / CIT-602: useWorkflowPersistence's offline fallback replays on the
  // next `online` event. It is scoped by user and organisation and cleared
  // whenever the session ends or the user changes.
  describe('offline workflow cache (CIT-590, CIT-602)', () => {
    const userA = { userId: 'sub-a', organization: 'org-1' };

    it('builds the offline key from user, organisation and workflow under the offline prefix', () => {
      expect(workflowOfflineStorageKey(userA, 'wf-1')).toBe('workflow-offline:sub-a:org-1:wf-1');
      expect(workflowOfflineStorageKey(userA, 'wf-1').startsWith(WORKFLOW_OFFLINE_PREFIX)).toBe(true);
    });

    it('builds distinct keys for two users, two organisations and two workflows', () => {
      const base = workflowOfflineStorageKey(userA, 'wf-1');
      expect(workflowOfflineStorageKey({ userId: 'sub-b', organization: 'org-1' }, 'wf-1')).not.toBe(base);
      expect(workflowOfflineStorageKey({ userId: 'sub-a', organization: 'org-2' }, 'wf-1')).not.toBe(base);
      expect(workflowOfflineStorageKey(userA, 'wf-2')).not.toBe(base);
    });

    it('keeps a colon in an organisation name from shifting the key segments', () => {
      const a = workflowOfflineStorageKey({ userId: 'u', organization: 'x:y' }, 'z');
      const b = workflowOfflineStorageKey({ userId: 'u', organization: 'x' }, 'y:z');
      expect(a).not.toBe(b);
    });

    it('uses a fixed placeholder for a user without an organisation', () => {
      expect(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1')).toBe('workflow-offline:sub-a:_none:wf-1');
    });

    it('clearSignedOutUserStorage removes every offline workflow draft, scoped and legacy', () => {
      localStorage.setItem(
        workflowOfflineStorageKey(userA, 'wf-1'),
        JSON.stringify({ workflowId: 'wf-1', version: 3, definition: '{"nodes":["secret"]}' })
      );
      localStorage.setItem(workflowOfflineStorageKey({ userId: 'sub-b' }, 'wf-2'), '{"workflowId":"wf-2"}');
      localStorage.setItem(`${LEGACY_WORKFLOW_OFFLINE_PREFIX}wf-3`, '{"workflowId":"wf-3"}');
      localStorage.setItem('unrelated-key', 'keep-me');

      clearSignedOutUserStorage();

      expect(localStorage.getItem(workflowOfflineStorageKey(userA, 'wf-1'))).toBeNull();
      expect(localStorage.getItem(workflowOfflineStorageKey({ userId: 'sub-b' }, 'wf-2'))).toBeNull();
      expect(localStorage.getItem('workflow-wf-3')).toBeNull();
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

  describe('claimStorageForUser (CIT-602)', () => {
    it('records the first user without clearing anything', () => {
      localStorage.setItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'), '{}');

      expect(claimStorageForUser('sub-a')).toBe(false);

      expect(localStorage.getItem(STORAGE_OWNER_KEY)).toBe('sub-a');
      expect(localStorage.getItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'))).toBe('{}');
    });

    it('keeps drafts when the same user signs in again', () => {
      claimStorageForUser('sub-a');
      localStorage.setItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'), '{}');

      expect(claimStorageForUser('sub-a')).toBe(false);

      expect(localStorage.getItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'))).toBe('{}');
    });

    it('clears every user-bound key when a different user signs in, and records the new owner', () => {
      claimStorageForUser('sub-a');
      localStorage.setItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'), '{}');
      localStorage.setItem(workflowAutosaveStorageKey('sub-a'), '{}');
      localStorage.setItem('unrelated-key', 'keep-me');

      expect(claimStorageForUser('sub-b')).toBe(true);

      expect(localStorage.getItem(workflowOfflineStorageKey({ userId: 'sub-a' }, 'wf-1'))).toBeNull();
      expect(localStorage.getItem(workflowAutosaveStorageKey('sub-a'))).toBeNull();
      expect(localStorage.getItem('unrelated-key')).toBe('keep-me');
      expect(localStorage.getItem(STORAGE_OWNER_KEY)).toBe('sub-b');
    });

    it('forgets the owner on sign-out so the next user starts clean', () => {
      claimStorageForUser('sub-a');
      clearSignedOutUserStorage();
      expect(localStorage.getItem(STORAGE_OWNER_KEY)).toBeNull();
    });
  });
});

describe('design-assessment draft key (CIT-735)', () => {
  beforeEach(() => localStorage.clear());

  it('is scoped by user and Project and uses the shared prefix', () => {
    const key = designAssessmentDraftKey('u1', 'p1');
    expect(key.startsWith(DESIGN_ASSESSMENT_DRAFT_PREFIX)).toBe(true);
    expect(key).not.toBe(designAssessmentDraftKey('u2', 'p1'));
    expect(key).not.toBe(designAssessmentDraftKey('u1', 'p2'));
    expect(designAssessmentDraftKey('a:b', 'c')).not.toBe(designAssessmentDraftKey('a', 'b:c'));
  });

  it('is removed on sign-out', () => {
    const key = designAssessmentDraftKey('u1', 'p1');
    localStorage.setItem(key, '{}');
    clearSignedOutUserStorage();
    expect(localStorage.getItem(key)).toBeNull();
  });
});
