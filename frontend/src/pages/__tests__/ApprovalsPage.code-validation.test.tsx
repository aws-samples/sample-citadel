import React from 'react';
import { render, screen, fireEvent, act, cleanup, within } from '@testing-library/react';
import '@testing-library/jest-dom';

interface MockProps extends Record<string, unknown> { children?: React.ReactNode }

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/ui/table', () => ({
  Table: ({ children }: MockProps) => React.createElement('table', null, children),
  TableHeader: ({ children }: MockProps) => React.createElement('thead', null, children),
  TableBody: ({ children }: MockProps) => React.createElement('tbody', null, children),
  TableRow: ({ children, ...rest }: MockProps) => React.createElement('tr', rest, children),
  TableHead: ({ children, ...rest }: MockProps) => React.createElement('th', rest, children),
  TableCell: ({ children, ...rest }: MockProps) => React.createElement('td', rest, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: MockProps) => React.createElement('span', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: MockProps & { onClick?: () => void; disabled?: boolean }) =>
    React.createElement('button', { onClick, disabled, ...rest }, children),
}));
jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({ checked, onCheckedChange, disabled, ...rest }: MockProps & { checked?: boolean | 'indeterminate'; onCheckedChange?: (v: boolean) => void; disabled?: boolean }) =>
    React.createElement('input', { type: 'checkbox', checked: checked === true, onChange: () => onCheckedChange?.(!checked), disabled, ...rest }),
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectTrigger: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectContent: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectItem: ({ children }: MockProps) => React.createElement('div', null, children),
  SelectValue: () => null,
}));
jest.mock('@/components/ApprovalDecisionDialog', () => ({
  ApprovalDecisionDialog: ({ onConfirm }: { onConfirm?: () => void }) =>
    React.createElement('button', { 'data-testid': 'dialog-confirm', onClick: () => onConfirm?.() }, 'Confirm'),
}));
jest.mock('@/components/BulkApprovalDialog', () => ({ BulkApprovalDialog: () => null }));
jest.mock('@/services/approvalsService', () => ({
  approvalsService: { listPendingApprovals: jest.fn(), decideApproval: jest.fn() },
}));
jest.mock('@/hooks/useBulkApproval', () => ({
  useBulkApproval: () => ({
    execute: jest.fn(), results: [], progress: { completed: 0, total: 0 },
    isExecuting: false, retryFailed: jest.fn(), reset: jest.fn(),
  }),
}));

import { approvalsService, type PendingApprovalItem } from '../../services/approvalsService';
import { ApprovalsPage } from '../ApprovalsPage';

const mockList = approvalsService.listPendingApprovals as jest.Mock;
const mockDecide = approvalsService.decideApproval as jest.Mock;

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

describe('ApprovalsPage — code validation (CIT-833)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(cleanup);

  it('has a "Code check" column', async () => {
    mockList.mockResolvedValue({ items: [makeRecord()], nextToken: null });
    await act(async () => { render(React.createElement(ApprovalsPage)); });
    expect(screen.getByRole('columnheader', { name: 'Code check' })).toBeInTheDocument();
  });

  it('shows an agent\'s findings in its row', async () => {
    mockList.mockResolvedValue({
      items: [
        makeRecord({
          recordId: 'r1',
          codeValidation: { state: 'FINDINGS', findings: ["import of 'subprocess' is not allowed"], checkedAt: null },
        }),
      ],
      nextToken: null,
    });
    await act(async () => { render(React.createElement(ApprovalsPage)); });
    const row = screen.getByTestId('row-r1');
    expect(within(row).getByText("import of 'subprocess' is not allowed")).toBeInTheDocument();
  });

  it('shows the not-checked and stale states in their rows', async () => {
    mockList.mockResolvedValue({
      items: [
        makeRecord({ recordId: 'r1', codeValidation: { state: 'NOT_CHECKED', findings: [], checkedAt: null } }),
        makeRecord({ recordId: 'r2', codeValidation: { state: 'STALE', findings: [], checkedAt: null } }),
      ],
      nextToken: null,
    });
    await act(async () => { render(React.createElement(ApprovalsPage)); });
    expect(within(screen.getByTestId('row-r1')).getByText(/code not checked/i)).toBeInTheDocument();
    expect(within(screen.getByTestId('row-r2')).getByText(/changed since it was checked/i)).toBeInTheDocument();
  });

  it('leaves a tool row without a code check note', async () => {
    mockList.mockResolvedValue({
      items: [makeRecord({ recordId: 't1', recordType: 'tool' })],
      nextToken: null,
    });
    await act(async () => { render(React.createElement(ApprovalsPage)); });
    expect(within(screen.getByTestId('row-t1')).queryByRole('note')).not.toBeInTheDocument();
  });

  it('approval stays possible for a record with findings', async () => {
    mockList.mockResolvedValue({
      items: [
        makeRecord({
          recordId: 'r1',
          codeValidation: { state: 'FINDINGS', findings: ['bad'], checkedAt: null },
        }),
      ],
      nextToken: null,
    });
    mockDecide.mockResolvedValue(undefined);
    await act(async () => { render(React.createElement(ApprovalsPage)); });

    expect(screen.getByTestId('approve-r1')).toBeEnabled();
    fireEvent.click(screen.getByTestId('approve-r1'));
    await act(async () => { fireEvent.click(screen.getByTestId('dialog-confirm')); });

    expect(mockDecide).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: 'r1', decision: 'APPROVED' }),
    );
  });
});
