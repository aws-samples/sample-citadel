import React from 'react';
import type { CodeValidationInfo } from '../services/approvalsService';

export interface CodeValidationNoticeProps {
  /** Absent for a record that has no code (a tool or an app): renders nothing. */
  validation?: CodeValidationInfo | null;
}

/**
 * What the code validator said about an agent's code, shown to the approver
 * (CIT-833). Advice only: nothing here disables an approval.
 *
 * Findings come from the validator's messages about code its author wrote.
 * They are rendered as React text nodes and never as HTML, so a message that
 * contains markup shows as characters.
 */
export const CodeValidationNotice: React.FC<CodeValidationNoticeProps> = ({ validation }) => {
  if (!validation) return null;

  switch (validation.state) {
    case 'FINDINGS': {
      const n = validation.findings.length;
      return (
        <div role="note" className="text-sm text-destructive" data-testid="code-validation-findings">
          <p className="font-medium">
            Code validator: {n} {n === 1 ? 'finding' : 'findings'}
          </p>
          <ul className="list-disc pl-5 break-words">
            {validation.findings.map((finding, i) => (
              <li key={i}>{finding}</li>
            ))}
          </ul>
        </div>
      );
    }
    case 'PASSED':
      return (
        <p role="note" className="text-sm text-muted-foreground" data-testid="code-validation-passed">
          Code validator: no findings
        </p>
      );
    case 'STALE':
      return (
        <p role="note" className="text-sm text-muted-foreground" data-testid="code-validation-stale">
          Code validator: the code changed since it was checked
        </p>
      );
    case 'NOT_CHECKED':
    default:
      return (
        <p role="note" className="text-sm text-muted-foreground" data-testid="code-validation-not-checked">
          Code validator: code not checked
        </p>
      );
  }
};
