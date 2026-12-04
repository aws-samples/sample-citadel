/**
 * Ledger scope display helpers.
 *
 * `scopeEvaluated` is a free string on a GovernanceFinding. Scopes with an
 * entry below get a readable label; every other scope (including ones added
 * by a newer backend) renders as its raw string, so an unknown scope is never
 * hidden.
 */

export interface ScopeDisplay {
  /** Text shown in the Scope / Contract column. */
  label: string;
  /** The raw scope string, shown as the tooltip. */
  scope: string;
  /** True for scopes that record a deletion (the row shows a trash icon). */
  isDelete: boolean;
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  'app-delete': 'App deleted',
  'agent-delete': 'Agent deleted',
  'approval-policy-put': 'Approval policy saved',
  'approval-policy-delete': 'Approval policy deleted',
};

export function describeScope(scope: string): ScopeDisplay {
  const label = Object.prototype.hasOwnProperty.call(SCOPE_LABELS, scope)
    ? SCOPE_LABELS[scope]
    : scope;
  return {
    label,
    scope,
    isDelete:
      scope === 'app-delete' || scope === 'agent-delete' || scope === 'approval-policy-delete',
  };
}
