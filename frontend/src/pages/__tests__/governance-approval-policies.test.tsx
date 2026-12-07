/**
 * GovernanceApprovalPolicies tests (CIT-031).
 *
 * Role matrix (decision d13e33a0 D4): an admin lists, creates, edits,
 * enables/disables and deletes; an architect lists read-only; anyone else
 * sees a notice and nothing is requested. The organisation sent to the
 * server is the caller's own, never the admin's organisation picker.
 *
 * The Radix select, dialog and switch are replaced with native elements, the
 * same approach as the other governance page tests.
 */
import { Children } from 'react';
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode } from 'react';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

type SelectProps = {
  children?: ReactNode;
  value?: string;
  onValueChange?: (value: string) => void;
  id?: string;
  'data-testid'?: string;
  'aria-label'?: string;
};

// A native <select> stands in for the Radix select, which needs pointer
// events. The trigger's test id and label move onto it.
jest.mock('../../components/ui/select', () => {
  const SelectTrigger = (_props: SelectProps) => null;
  const SelectContent = ({ children }: SelectProps) => <>{children}</>;
  const SelectValue = () => null;
  const SelectItem = ({ children, value }: { children?: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  );
  const Select = ({ children, value, onValueChange }: SelectProps) => {
    let trigger: SelectProps = {};
    const items: ReactNode[] = [];
    Children.forEach(children, (child) => {
      const el = child as ReactElement<SelectProps>;
      if (el?.type === SelectTrigger) trigger = el.props;
      else if (el?.type === SelectContent) items.push(el.props.children);
    });
    return (
      <select
        data-testid={trigger['data-testid']}
        aria-label={trigger['aria-label']}
        id={trigger.id}
        value={value}
        onChange={(e) => onValueChange?.(e.target.value)}
      >
        {items}
      </select>
    );
  };
  return { Select, SelectTrigger, SelectContent, SelectValue, SelectItem };
});

jest.mock('../../components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
    disabled,
    ...rest
  }: InputHTMLAttributes<HTMLInputElement> & { onCheckedChange?: (v: boolean) => void }) => (
    <input
      type="checkbox"
      checked={!!checked}
      disabled={disabled}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
      {...rest}
    />
  ),
}));

type Wrapped = HTMLAttributes<HTMLElement> & { onOpenChange?: unknown };

jest.mock('../../components/ui/dialog', () => {
  const strip = ({ onOpenChange: _drop, ...dom }: Wrapped) => dom;
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: (p: Wrapped) => <div {...strip(p)} />,
    DialogHeader: (p: Wrapped) => <div {...strip(p)} />,
    DialogFooter: (p: Wrapped) => <div {...strip(p)} />,
    DialogTitle: (p: Wrapped) => <h2 {...strip(p)} />,
    DialogDescription: (p: Wrapped) => <p {...strip(p)} />,
  };
});

jest.mock('../../components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="alertdialog">{children}</div> : null,
  AlertDialogContent: (p: HTMLAttributes<HTMLDivElement>) => <div {...p} />,
  AlertDialogHeader: (p: HTMLAttributes<HTMLDivElement>) => <div {...p} />,
  AlertDialogFooter: (p: HTMLAttributes<HTMLDivElement>) => <div {...p} />,
  AlertDialogTitle: (p: HTMLAttributes<HTMLHeadingElement>) => <h2 {...p} />,
  AlertDialogDescription: (p: HTMLAttributes<HTMLParagraphElement>) => <p {...p} />,
  AlertDialogAction: ({ children, onClick, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
  AlertDialogCancel: ({ children, onClick, disabled }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const mockUseOrganization = jest.fn();
jest.mock('../../contexts/OrganizationContext', () => ({
  useOrganization: () => mockUseOrganization(),
}));

const mockList = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
jest.mock('../../services/approvalPolicyService', () => ({
  ...jest.requireActual('../../services/approvalPolicyService'),
  approvalPolicyService: {
    listApprovalPolicies: (...a: unknown[]) => mockList(...a),
    putApprovalPolicy: (...a: unknown[]) => mockPut(...a),
    deleteApprovalPolicy: (...a: unknown[]) => mockDelete(...a),
  },
}));

import { GovernanceApprovalPolicies } from '../governance/ApprovalPolicies';
import type { ApprovalPolicy } from '../../services/approvalPolicyService';

const ORG = 'org-a';

const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({
  orgId: ORG,
  policyId: 'pol-1',
  version: 3,
  enabled: true,
  priority: 100,
  description: 'Shell needs a human',
  selector: { agentId: '*', toolName: 'shell', riskClass: '*', argMatch: [] },
  action: 'require_approval',
  cache: 'call',
  timeoutSeconds: 3600,
  approverRole: 'architect',
  createdBy: 'creator',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedBy: 'creator',
  updatedAt: '2026-01-01T00:00:00.000Z',
  valid: true,
  ...over,
});

function asRole(role: 'admin' | 'architect' | 'developer', extra: Record<string, unknown> = {}) {
  mockUseOrganization.mockReturnValue({
    isAdmin: role === 'admin',
    selectedOrganization: 'picker-org',
    currentUser: { role, organization: ORG },
    ...extra,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockList.mockResolvedValue([policy()]);
  mockPut.mockResolvedValue(policy());
  mockDelete.mockResolvedValue({ orgId: ORG, policyId: 'pol-1', deleted: true });
});

const renderPage = () => render(<GovernanceApprovalPolicies />);
const loaded = async () => screen.findByTestId('approval-policies-table');

describe('who sees what', () => {
  test('a developer sees a notice and nothing is requested', async () => {
    asRole('developer');
    renderPage();
    expect(await screen.findByTestId('approval-policies-forbidden')).toBeInTheDocument();
    expect(mockList).not.toHaveBeenCalled();
    expect(screen.queryByTestId('approval-policy-create')).not.toBeInTheDocument();
  });

  test('an admin with no organisation is told so and nothing is requested', async () => {
    mockUseOrganization.mockReturnValue({
      isAdmin: true,
      currentUser: { role: 'admin' },
    });
    renderPage();
    expect(await screen.findByTestId('approval-policies-no-org')).toBeInTheDocument();
    expect(mockList).not.toHaveBeenCalled();
    expect(screen.queryByTestId('approval-policy-create')).not.toBeInTheDocument();
  });

  test('an admin lists their own organisation, not the organisation picker', async () => {
    asRole('admin');
    renderPage();
    await loaded();
    expect(mockList).toHaveBeenCalledWith(ORG);
  });

  test('an admin gets create, edit, delete and the enable switch', async () => {
    asRole('admin');
    renderPage();
    await loaded();
    expect(screen.getByTestId('approval-policy-create')).toBeInTheDocument();
    expect(screen.getByTestId('approval-policy-edit-pol-1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-policy-delete-pol-1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-policy-toggle-pol-1')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-policies-readonly-banner')).not.toBeInTheDocument();
  });

  test('an architect sees the list read-only: no create, edit, delete or switch', async () => {
    asRole('architect');
    renderPage();
    await loaded();
    expect(mockList).toHaveBeenCalledWith(ORG);
    expect(screen.getByTestId('approval-policies-readonly-banner')).toBeInTheDocument();
    expect(screen.getByTestId('approval-policy-row-pol-1')).toBeInTheDocument();
    expect(screen.getByTestId('approval-policy-enabled-pol-1')).toHaveTextContent('Yes');
    for (const id of [
      'approval-policy-create',
      'approval-policy-edit-pol-1',
      'approval-policy-delete-pol-1',
      'approval-policy-toggle-pol-1',
    ]) {
      expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    }
  });
});

describe('the list', () => {
  beforeEach(() => asRole('admin'));

  test('shows the match, the action and the settings of each policy', async () => {
    mockList.mockResolvedValue([
      policy({
        policyId: 'pol-s3',
        selector: {
          agentId: 'agent-1',
          toolName: 'aws_s3_*',
          riskClass: 'high',
          argMatch: [{ path: 'bucket', op: 'eq', value: '"prod"' }],
        },
        action: 'deny',
        cache: 'execution',
        timeoutSeconds: null,
        approverRole: 'admin',
      }),
    ]);
    renderPage();
    const row = await screen.findByTestId('approval-policy-row-pol-s3');
    expect(row).toHaveTextContent('agent agent-1 · tool aws_s3_* · risk high · 1 argument match');
    expect(row).toHaveTextContent('bucket eq "prod"');
    expect(within(row).getByTestId('approval-policy-action-pol-s3')).toHaveTextContent('Deny');
    expect(row).toHaveTextContent('Whole execution');
    expect(row).toHaveTextContent('none');
    expect(row).toHaveTextContent('admin');
  });

  test('flags a row the workers would ignore', async () => {
    mockList.mockResolvedValue([policy({ policyId: 'bad', valid: false, action: 'allow-all' })]);
    renderPage();
    expect(await screen.findByTestId('approval-policy-invalid-bad')).toHaveTextContent(
      'Ignored by workers',
    );
  });

  test('does not flag a valid row', async () => {
    renderPage();
    await loaded();
    expect(screen.queryByTestId('approval-policy-invalid-pol-1')).not.toBeInTheDocument();
  });

  test('says there are no policies when the list is empty', async () => {
    mockList.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByTestId('approval-policies-empty')).toBeInTheDocument();
  });

  test('a failed load shows the error, not an empty list, and Retry loads again', async () => {
    mockList.mockRejectedValueOnce(new Error('Failed to load approval policies'));
    renderPage();
    expect(await screen.findByTestId('approval-policies-error')).toHaveTextContent(
      'Failed to load approval policies',
    );
    expect(screen.queryByTestId('approval-policies-empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('approval-policies-retry'));
    await loaded();
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  test('tells the reader that the enforcement mode decides whether a match blocks', async () => {
    renderPage();
    await loaded();
    expect(screen.getByTestId('approval-policies-effect-note')).toHaveTextContent(
      /shadow or permissive/,
    );
  });
});

describe('creating a policy', () => {
  beforeEach(() => asRole('admin'));

  const openCreate = async () => {
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-create'));
    return screen.findByTestId('approval-policy-dialog');
  };

  test('sends the caller org, no id and no version, then reloads', async () => {
    await openCreate();
    fireEvent.change(screen.getByTestId('approval-policy-form-toolName'), {
      target: { value: 'aws_s3_*' },
    });
    fireEvent.change(screen.getByTestId('approval-policy-form-action'), {
      target: { value: 'deny' },
    });
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toMatchObject({
      orgId: ORG,
      policyId: null,
      expectedVersion: null,
      action: 'deny',
      selector: { agentId: '*', toolName: 'aws_s3_*', riskClass: '*', argMatch: [] },
      cache: 'call',
      approverRole: 'architect',
      priority: 500,
      enabled: true,
      timeoutSeconds: null,
    });
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('approval-policy-dialog')).not.toBeInTheDocument();
  });

  test('a bad tool pattern is refused on the page and nothing is sent', async () => {
    await openCreate();
    fireEvent.change(screen.getByTestId('approval-policy-form-toolName'), {
      target: { value: 'aws_*_put' },
    });
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    expect(await screen.findByTestId('error-toolName')).toBeInTheDocument();
    expect(mockPut).not.toHaveBeenCalled();
    expect(screen.getByTestId('approval-policy-dialog')).toBeInTheDocument();
  });

  test('an argument match carries its JSON value, and bad JSON is refused', async () => {
    await openCreate();
    fireEvent.click(screen.getByTestId('approval-policy-add-arg'));
    fireEvent.change(screen.getByTestId('approval-policy-arg-0-path'), {
      target: { value: 'options.region' },
    });
    fireEvent.change(screen.getByTestId('approval-policy-arg-0-value'), {
      target: { value: '{oops' },
    });
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    expect(await screen.findByTestId('error-argMatch.0.value')).toBeInTheDocument();
    expect(mockPut).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('approval-policy-arg-0-value'), {
      target: { value: '"eu-west-1"' },
    });
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0].selector.argMatch).toEqual([
      { path: 'options.region', op: 'eq', value: '"eu-west-1"' },
    ]);
  });

  test('the argument match field explains the supervisor-path rule and is tied to its controls', async () => {
    await openCreate();
    const help = screen.getByTestId('approval-policy-argmatch-help');
    expect(help).toHaveTextContent(/supervisor/i);
    expect(help).toHaveTextContent(/blocks the tool for the whole task/i);
    expect(help).toHaveTextContent(/auto.approve does not lift/i);
    expect(help).toHaveTextContent(/every (supervisor )?tool/i);

    const group = screen.getByRole('group', { name: /argument matches/i });
    expect(group).toHaveAttribute('aria-describedby', help.id);
    expect(help.id).not.toBe('');
    expect(screen.getByTestId('approval-policy-add-arg')).toHaveAttribute(
      'aria-describedby',
      help.id,
    );

    fireEvent.click(screen.getByTestId('approval-policy-add-arg'));
    for (const part of ['path', 'value']) {
      expect(screen.getByTestId(`approval-policy-arg-0-${part}`)).toHaveAttribute(
        'aria-describedby',
        help.id,
      );
    }
  });

  test('an argument match can be removed again', async () => {
    await openCreate();
    fireEvent.click(screen.getByTestId('approval-policy-add-arg'));
    expect(screen.getByTestId('approval-policy-arg-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('approval-policy-arg-0-remove'));
    expect(screen.queryByTestId('approval-policy-arg-0')).not.toBeInTheDocument();
  });

  test('stops adding matches at five', async () => {
    await openCreate();
    const add = screen.getByTestId('approval-policy-add-arg');
    for (let i = 0; i < 5; i++) fireEvent.click(add);
    expect(add).toBeDisabled();
  });

  test('a server refusal is shown in the dialog and the dialog stays open', async () => {
    mockPut.mockRejectedValueOnce(
      new Error('ValidationError: an organization may hold at most 500 approval policies'),
    );
    await openCreate();
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    expect(await screen.findByTestId('approval-policy-save-error')).toHaveTextContent(
      'an organization may hold at most 500 approval policies',
    );
    expect(screen.getByTestId('approval-policy-dialog')).toBeInTheDocument();
  });
});

describe('editing a policy', () => {
  beforeEach(() => asRole('admin'));

  const openEdit = async () => {
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-edit-pol-1'));
    return screen.findByTestId('approval-policy-dialog');
  };

  test('opens with the stored values and a fixed policy id', async () => {
    await openEdit();
    expect(screen.getByTestId('approval-policy-form-policyId')).toHaveValue('pol-1');
    expect(screen.getByTestId('approval-policy-form-policyId')).toBeDisabled();
    expect(screen.getByTestId('approval-policy-form-toolName')).toHaveValue('shell');
    expect(screen.getByTestId('approval-policy-form-timeoutSeconds')).toHaveValue('3600');
    expect(screen.getByTestId('approval-policy-form-priority')).toHaveValue('100');
  });

  test('saves with the version it read', async () => {
    await openEdit();
    fireEvent.change(screen.getByTestId('approval-policy-form-action'), {
      target: { value: 'auto_approve' },
    });
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toMatchObject({
      orgId: ORG,
      policyId: 'pol-1',
      expectedVersion: 3,
      action: 'auto_approve',
    });
  });

  test('a version conflict is explained and keeps the dialog open', async () => {
    mockPut.mockRejectedValueOnce(
      new Error('ConflictError: approval policy pol-1 is at version 4, not 3; reload and retry'),
    );
    await openEdit();
    fireEvent.click(screen.getByTestId('approval-policy-save'));
    expect(await screen.findByTestId('approval-policy-save-error')).toHaveTextContent(
      'This policy changed since you opened it',
    );
    expect(screen.getByTestId('approval-policy-dialog')).toBeInTheDocument();
  });
});

describe('enabling and disabling', () => {
  beforeEach(() => asRole('admin'));

  test('turning the switch off saves enabled=false with the version, then reloads', async () => {
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-toggle-pol-1'));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut.mock.calls[0][0]).toMatchObject({
      orgId: ORG,
      policyId: 'pol-1',
      expectedVersion: 3,
      enabled: false,
      action: 'require_approval',
    });
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  });

  test('a failed toggle shows the error and reloads the real state', async () => {
    mockPut.mockRejectedValueOnce(new Error('ConflictError: stale'));
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-toggle-pol-1'));
    expect(await screen.findByTestId('approval-policies-action-error')).toHaveTextContent(
      'changed since you opened it',
    );
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  });
});

describe('deleting a policy', () => {
  beforeEach(() => asRole('admin'));

  test('asks first, then deletes by org and id and reloads', async () => {
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-delete-pol-1'));
    expect(await screen.findByTestId('approval-policy-delete-dialog')).toHaveTextContent('pol-1');
    expect(mockDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('approval-policy-delete-confirm'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith(ORG, 'pol-1'));
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('approval-policy-delete-dialog')).not.toBeInTheDocument();
  });

  test('cancelling deletes nothing', async () => {
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-delete-pol-1'));
    const dialog = await screen.findByTestId('approval-policy-delete-dialog');
    fireEvent.click(within(dialog).getByText('Cancel'));
    expect(mockDelete).not.toHaveBeenCalled();
  });

  test('a refused delete shows why', async () => {
    mockDelete.mockRejectedValueOnce(new Error('Forbidden: admin required'));
    renderPage();
    await loaded();
    fireEvent.click(screen.getByTestId('approval-policy-delete-pol-1'));
    fireEvent.click(await screen.findByTestId('approval-policy-delete-confirm'));
    expect(await screen.findByTestId('approval-policies-action-error')).toHaveTextContent(
      'Only an admin can change approval policies',
    );
  });
});
