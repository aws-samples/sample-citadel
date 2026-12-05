import {
  assignableRolesForOrgAdmin,
  formatRoleLabel,
  isAccessDeniedMessage,
  isAdminTierRole,
} from '../adminTier';

describe('isAdminTierRole', () => {
  it.each(['admin', 'org-admin'])('is true for %s', (role) => {
    expect(isAdminTierRole(role)).toBe(true);
  });

  it.each(['developer', 'architect', 'viewer', 'Admin', 'org-admins', 'administrator', '', undefined, null])(
    'is false for %p',
    (role) => {
      expect(isAdminTierRole(role as string | null | undefined)).toBe(false);
    },
  );
});

describe('assignableRolesForOrgAdmin', () => {
  it('drops admin and org-admin and keeps the rest in order', () => {
    expect(assignableRolesForOrgAdmin(['admin', 'architect', 'developer', 'org-admin', 'viewer'])).toEqual([
      'architect',
      'developer',
      'viewer',
    ]);
  });

  it('returns an empty list when only admin-tier roles exist', () => {
    expect(assignableRolesForOrgAdmin(['admin', 'org-admin'])).toEqual([]);
  });
});

describe('isAccessDeniedMessage', () => {
  it.each(['Access denied', 'GraphQL error: Access denied', 'CrossOrgAccessError: nope', 'ACCESS DENIED'])(
    'matches %p',
    (m) => expect(isAccessDeniedMessage(m)).toBe(true),
  );

  it.each([
    'Organisation administrators cannot change their own role',
    'Failed to assign role',
    '',
    undefined,
  ])('does not match %p', (m) => expect(isAccessDeniedMessage(m)).toBe(false));
});

describe('formatRoleLabel', () => {
  it.each([
    ['developer', 'Developer'],
    ['project_manager', 'Project Manager'],
    ['org-admin', 'Org Admin'],
  ])('%s -> %s', (role, label) => expect(formatRoleLabel(role)).toBe(label));
});
