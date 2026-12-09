import {
  NO_MEMBERSHIP_REASON,
  OTHER_ORG_READ_ONLY_REASON,
  readOnlyReason,
} from '../otherOrgReadOnly';

const admin = { role: 'admin', organization: 'org-A' };

describe('readOnlyReason', () => {
  it('refuses a platform admin the rows of another organisation', () => {
    expect(readOnlyReason(admin, 'org-B')).toBe(
      'Read-only: belongs to another organisation',
    );
    expect(OTHER_ORG_READ_ONLY_REASON).toBe(
      'Read-only: belongs to another organisation',
    );
  });

  it('leaves the admin its own organisation, compared byte for byte', () => {
    expect(readOnlyReason(admin, 'org-A')).toBeNull();
    expect(readOnlyReason(admin, 'Org-A')).toBe(OTHER_ORG_READ_ONLY_REASON);
  });

  it('leaves rows with no organisation and the shared sentinels alone', () => {
    expect(readOnlyReason(admin, undefined)).toBeNull();
    expect(readOnlyReason(admin, '')).toBeNull();
    expect(readOnlyReason(admin, 'All Organizations')).toBeNull();
    expect(readOnlyReason(admin, 'system')).toBeNull();
  });

  it('makes every row read-only for an admin with no organisation', () => {
    const noClaim = { role: 'admin', organization: null };
    expect(readOnlyReason(noClaim, 'org-A')).toBe(NO_MEMBERSHIP_REASON);
    expect(readOnlyReason(noClaim, undefined)).toBe(NO_MEMBERSHIP_REASON);
    expect(readOnlyReason(noClaim, 'All Organizations')).toBe(
      NO_MEMBERSHIP_REASON,
    );
  });

  it.each(['org-admin', 'architect', 'developer', 'project_manager', undefined])(
    'does not change anything for %s',
    (role) => {
      expect(readOnlyReason({ role, organization: 'org-A' }, 'org-B')).toBeNull();
      expect(readOnlyReason({ role, organization: null }, 'org-B')).toBeNull();
    },
  );

  it('does nothing before the caller is known', () => {
    expect(readOnlyReason(null, 'org-B')).toBeNull();
  });
});
