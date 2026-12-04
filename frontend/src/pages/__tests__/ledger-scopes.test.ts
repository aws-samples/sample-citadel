import { describeScope } from '../governance/ledgerScopes';

describe('describeScope', () => {
  it.each([
    ['app-delete', 'App deleted'],
    ['agent-delete', 'Agent deleted'],
    ['approval-policy-delete', 'Approval policy deleted'],
  ])('labels %s as %s and marks it as a delete', (scope, label) => {
    expect(describeScope(scope)).toEqual({ label, scope, isDelete: true });
  });

  it('labels a policy save without marking it as a delete', () => {
    expect(describeScope('approval-policy-put')).toEqual({
      label: 'Approval policy saved',
      scope: 'approval-policy-put',
      isDelete: false,
    });
  });

  it.each(['registry-approval', 'org-enforcement-mode', 'brand-new-scope'])(
    'passes %s through unchanged',
    (scope) => {
      expect(describeScope(scope)).toEqual({
        label: scope,
        scope,
        isDelete: false,
      });
    },
  );

  it('does not resolve inherited object keys to a label', () => {
    expect(describeScope('constructor').label).toBe('constructor');
    expect(describeScope('toString').isDelete).toBe(false);
  });
});
