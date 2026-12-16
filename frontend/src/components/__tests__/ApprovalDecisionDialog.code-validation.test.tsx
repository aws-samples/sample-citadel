import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom';

interface MockProps extends Record<string, unknown> { children?: React.ReactNode }

jest.mock('../ui/alert-dialog', () => ({
  AlertDialog: ({ children, open }: MockProps & { open?: boolean }) =>
    open ? React.createElement('div', { role: 'dialog' }, children) : null,
  AlertDialogContent: ({ children }: MockProps) => React.createElement('div', null, children),
  AlertDialogHeader: ({ children }: MockProps) => React.createElement('div', null, children),
  AlertDialogFooter: ({ children }: MockProps) => React.createElement('div', null, children),
  AlertDialogTitle: ({ children }: MockProps) => React.createElement('h2', null, children),
  AlertDialogDescription: ({ children }: MockProps) => React.createElement('p', null, children),
  AlertDialogAction: ({ children, onClick, disabled, ...rest }: MockProps & { onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { onClick, disabled, ...rest }, children),
  AlertDialogCancel: ({ children, onClick, disabled }: MockProps & { onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { onClick, disabled }, children),
}));
jest.mock('../ui/textarea', () => ({
  Textarea: (props: Record<string, unknown>) => React.createElement('textarea', props),
}));
jest.mock('../ui/label', () => ({
  Label: ({ children, htmlFor }: MockProps & { htmlFor?: string }) =>
    React.createElement('label', { htmlFor }, children),
}));

import { ApprovalDecisionDialog } from '../ApprovalDecisionDialog';
import type { PendingApprovalItem } from '../../services/approvalsService';

function record(overrides: Partial<PendingApprovalItem> = {}): PendingApprovalItem {
  return {
    recordId: 'r1',
    recordType: 'agent',
    name: 'my-agent',
    displayName: 'My Agent',
    orgId: 'org-1',
    submittedAt: '2026-10-01T10:00:00Z',
    createdBy: 'alice',
    status: 'PENDING_APPROVAL',
    ...overrides,
  };
}

describe('ApprovalDecisionDialog — code validation (CIT-833)', () => {
  afterEach(cleanup);

  it('shows the validator findings in the approve dialog', () => {
    render(
      <ApprovalDecisionDialog
        record={record({
          codeValidation: { state: 'FINDINGS', findings: ['use of eval is not allowed'], checkedAt: null },
        })}
        decision="APPROVED"
        onConfirm={jest.fn().mockResolvedValue(undefined)}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.getByText('use of eval is not allowed')).toBeInTheDocument();
  });

  it('still lets the approver approve over findings', () => {
    const onConfirm = jest.fn().mockResolvedValue(undefined);
    render(
      <ApprovalDecisionDialog
        record={record({
          codeValidation: { state: 'FINDINGS', findings: ['bad'], checkedAt: null },
        })}
        decision="APPROVED"
        onConfirm={onConfirm}
        onCancel={jest.fn()}
      />,
    );
    const confirm = screen.getByTestId('confirm-decision');
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith(undefined);
  });

  it('shows nothing extra for a record without a code validation', () => {
    render(
      <ApprovalDecisionDialog
        record={record({ recordType: 'tool' })}
        decision="APPROVED"
        onConfirm={jest.fn().mockResolvedValue(undefined)}
        onCancel={jest.fn()}
      />,
    );
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
