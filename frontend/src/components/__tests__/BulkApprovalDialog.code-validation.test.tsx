import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom';
import { BulkApprovalDialog } from '../BulkApprovalDialog';
import type { PendingApprovalItem } from '../../services/approvalsService';

interface MockProps extends Record<string, unknown> { children?: React.ReactNode }

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: MockProps & { open?: boolean }) =>
    open ? React.createElement('div', { 'data-testid': 'dialog-root' }, children) : null,
  DialogContent: ({ children, ...rest }: MockProps) => React.createElement('div', rest, children),
  DialogHeader: ({ children }: MockProps) => React.createElement('div', null, children),
  DialogTitle: ({ children, ...rest }: MockProps) => React.createElement('h2', rest, children),
  DialogDescription: ({ children }: MockProps) => React.createElement('p', null, children),
  DialogFooter: ({ children }: MockProps) => React.createElement('div', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: MockProps & { onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { onClick, disabled, ...rest }, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: MockProps) => React.createElement('span', null, children),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: Record<string, unknown>) => React.createElement('textarea', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...rest }: MockProps) => React.createElement('label', rest, children),
}));
jest.mock('@/components/ui/progress', () => ({
  Progress: (props: Record<string, unknown>) => React.createElement('div', props),
}));
jest.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children, ...rest }: MockProps) => React.createElement('div', rest, children),
  ScrollBar: () => null,
}));

function makeRecord(overrides: Partial<PendingApprovalItem> = {}): PendingApprovalItem {
  return {
    recordId: 'r1',
    recordType: 'agent',
    name: 'my-agent',
    displayName: 'My Agent',
    orgId: 'org-1',
    submittedAt: '2026-10-01T10:00:00Z',
    createdBy: 'alice',
    status: 'PENDING_APPROVAL',
    version: 2,
    ...overrides,
  };
}

describe('BulkApprovalDialog — code validation (CIT-833)', () => {
  afterEach(cleanup);

  const props = (records: PendingApprovalItem[]) => ({
    records,
    decision: 'APPROVED' as const,
    results: [],
    progress: { completed: 0, total: 0 },
    isExecuting: false,
    onConfirm: jest.fn(),
    onRetry: jest.fn(),
    onClose: jest.fn(),
  });

  it('shows each agent\'s findings next to its name', () => {
    render(
      <BulkApprovalDialog
        {...props([
          makeRecord({
            recordId: 'r1',
            displayName: 'Agent Alpha',
            codeValidation: { state: 'FINDINGS', findings: ['use of eval is not allowed'], checkedAt: null },
          }),
          makeRecord({
            recordId: 'r2',
            displayName: 'Agent Beta',
            codeValidation: { state: 'PASSED', findings: [], checkedAt: null },
          }),
          makeRecord({ recordId: 'r3', displayName: 'Tool Gamma', recordType: 'tool' }),
        ])}
      />,
    );
    expect(screen.getByText('use of eval is not allowed')).toBeInTheDocument();
    expect(screen.getByText(/no findings/i)).toBeInTheDocument();
    expect(screen.getAllByRole('note')).toHaveLength(2);
  });

  it('still lets the approver confirm over findings', () => {
    const p = props([
      makeRecord({
        codeValidation: { state: 'FINDINGS', findings: ['bad'], checkedAt: null },
      }),
    ]);
    render(<BulkApprovalDialog {...p} />);
    const confirm = screen.getByTestId('bulk-confirm');
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(p.onConfirm).toHaveBeenCalled();
  });

  it('renders markup in a finding as text', () => {
    const { container } = render(
      <BulkApprovalDialog
        {...props([
          makeRecord({
            codeValidation: { state: 'FINDINGS', findings: ['<img src=x onerror=alert(1)>'], checkedAt: null },
          }),
        ])}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });
});
