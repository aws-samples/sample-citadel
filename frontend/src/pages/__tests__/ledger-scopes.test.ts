import { describeScope } from '../governance/ledgerScopes';

describe('describeScope', () => {
  it.each([
    ['app-delete', 'App deleted'],
    ['agent-delete', 'Agent deleted'],
  ])('labels %s as %s and marks it as a delete', (scope, label) => {
    expect(describeScope(scope)).toEqual({ label, scope, isDelete: true });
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
