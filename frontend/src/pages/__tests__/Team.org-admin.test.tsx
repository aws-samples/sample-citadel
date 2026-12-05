/**
 * CIT-567 slice 2 (PR12): the Team page for an organisation administrator
 * (`org-admin`). The backend confines the five user-management mutations to
 * the caller's organisation (ADR 0003); these tests pin the UI side:
 *  - no organisation selector, create-user locked to the caller's organisation
 *  - the role picker offers no admin-tier role
 *  - actions on admin / org-admin users are disabled, with the reason
 *  - the caller cannot change its own role
 *  - platform-only controls (organisation create/delete, move user) are hidden
 *  - the backend's "Access denied" refusal is a fixed toast
 * and that a platform admin keeps every control.
 */
import type { ReactNode } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

/** Props the module mocks below read; everything else is passed through. */
type MockProps = {
  children?: ReactNode;
  className?: string;
  onClick?: () => void;
  disabled?: boolean;
  open?: boolean;
  value?: string;
  placeholder?: string;
  onValueChange?: (value: string) => void;
  isAdmin?: boolean;
  orgId?: string;
};

jest.mock('@/components/ui/card', () => ({
  Card: ({ children, className }: MockProps) => <div className={className}>{children}</div>,
  CardContent: ({ children }: MockProps) => <div>{children}</div>,
  CardDescription: ({ children }: MockProps) => <p>{children}</p>,
  CardHeader: ({ children }: MockProps) => <div>{children}</div>,
  CardTitle: ({ children }: MockProps) => <h3>{children}</h3>,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, className }: MockProps) => <span className={className}>{children}</span>,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    variant: _variant,
    size: _size,
    ...rest
  }: MockProps & React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button onClick={onClick} disabled={disabled} {...rest}>{children}</button>
  ),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
}));
jest.mock('@/components/ui/accordion', () => ({
  Accordion: ({ children }: MockProps) => <div>{children}</div>,
  AccordionItem: ({ children }: MockProps) => <div>{children}</div>,
  AccordionTrigger: ({ children, onClick }: MockProps) => <button onClick={onClick}>{children}</button>,
  AccordionContent: ({ children }: MockProps) => <div>{children}</div>,
}));
const mockSelectValue = 'developer';
jest.mock('@/components/ui/select', () => ({
  Select: ({ children, onValueChange }: MockProps) => (
    <div data-testid="select" onClick={() => onValueChange && onValueChange(mockSelectValue)}>{children}</div>
  ),
  SelectContent: ({ children }: MockProps) => <div>{children}</div>,
  SelectItem: ({ children, value }: MockProps) => <option value={value}>{children}</option>,
  SelectTrigger: ({ children }: MockProps) => <button>{children}</button>,
  SelectValue: ({ placeholder }: MockProps) => <span>{placeholder}</span>,
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: MockProps) => (open ? <div data-testid="dialog">{children}</div> : null),
  DialogContent: ({ children }: MockProps) => <div>{children}</div>,
  DialogDescription: ({ children }: MockProps) => <p>{children}</p>,
  DialogHeader: ({ children }: MockProps) => <div>{children}</div>,
  DialogTitle: ({ children }: MockProps) => <h2>{children}</h2>,
}));
jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ children, open }: MockProps) => (open ? <div data-testid="alert-dialog">{children}</div> : null),
  AlertDialogContent: ({ children }: MockProps) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: MockProps) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: MockProps) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: MockProps) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: MockProps) => <p>{children}</p>,
  AlertDialogAction: ({ children, onClick, disabled }: MockProps) => (
    <button onClick={onClick} disabled={disabled}>{children}</button>
  ),
  AlertDialogCancel: ({ children, onClick, disabled }: MockProps) => (
    <button onClick={onClick} disabled={disabled}>{children}</button>
  ),
}));
jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: MockProps) => <div>{children}</div>,
}));
jest.mock('@/components/TagPolicyEditor', () => ({
  TagPolicyEditor: ({ orgId, isAdmin }: MockProps) =>
    isAdmin ? <div data-testid={`tag-policy-${orgId}`}>tag policy</div> : null,
}));
jest.mock('@/components/governance/OrgEnforcementModeControl', () => ({
  OrgEnforcementModeControl: ({ isAdmin }: MockProps) =>
    isAdmin ? <div data-testid="enforcement-control" /> : null,
}));
jest.mock('@/components/governance/OrgExternalIdControl', () => ({
  OrgExternalIdControl: ({ isAdmin }: MockProps) =>
    isAdmin ? <div data-testid="external-id-control" /> : null,
}));
jest.mock('@/components/governance/OrgTrustedAccountsControl', () => ({
  OrgTrustedAccountsControl: ({ isAdmin }: MockProps) =>
    isAdmin ? <div data-testid="trusted-accounts-control" /> : null,
}));
jest.mock('@/hooks/useGovernanceMode', () => ({
  useGovernanceMode: () => ({ mode: undefined }),
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

const mkUser = (userId: string, name: string, role: string | undefined, organization = 'Acme') => ({
  userId,
  email: `${userId}@example.com`,
  name,
  givenName: name,
  familyName: 'User',
  role,
  organization,
  status: 'CONFIRMED',
  createdAt: '2025-01-01',
  enabled: true,
});

const users = [
  mkUser('oa1', 'Self OrgAdmin', 'org-admin'),
  mkUser('oa2', 'Peer OrgAdmin', 'org-admin'),
  mkUser('pa1', 'Platform Admin', 'admin'),
  mkUser('dev1', 'Dev One', 'developer'),
  mkUser('lobby1', 'Lobby Person', undefined),
];

const ALL_ROLES = ['admin', 'architect', 'developer', 'org-admin', 'viewer'];
const mockOrgs = [
  { orgId: 'org-1', name: 'Acme', description: 'Acme org', createdAt: '2025-01-01' },
  { orgId: 'org-2', name: 'Globex', description: 'Globex org', createdAt: '2025-01-01' },
];

jest.mock('@/services/userManagementService', () => ({
  userManagementService: {
    listUsers: jest.fn(),
    listAvailableRoles: jest.fn(),
    listOrganizations: jest.fn(),
    adminCreateUser: jest.fn(),
    assignUserRole: jest.fn(),
    removeUserRole: jest.fn(),
    adminResetUserPassword: jest.fn(),
    adminResendInvitation: jest.fn(),
    createOrganization: jest.fn(),
  },
}));

let mockCtx: Record<string, unknown> = {};
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => mockCtx,
}));

import { toast } from 'sonner';
import { userManagementService } from '@/services/userManagementService';
import { Team } from '../Team';
import {
  ACCESS_DENIED_MESSAGE,
  ADMIN_TIER_TARGET_MESSAGE,
  OWN_ROLE_LOCKED_MESSAGE,
} from '@/utils/adminTier';

const svc = () => userManagementService as unknown as Record<string, jest.Mock>;

function asOrgAdmin() {
  mockCtx = {
    selectedOrganization: 'Acme',
    currentUser: { userId: 'oa1', username: 'oa1@example.com', role: 'org-admin', organization: 'Acme' },
    isAdmin: false,
    isOrgAdmin: true,
  };
}

function asPlatformAdmin() {
  mockCtx = {
    selectedOrganization: 'All Organizations',
    currentUser: { userId: 'pa1', username: 'pa1@example.com', role: 'admin', organization: 'Acme' },
    isAdmin: true,
    isOrgAdmin: false,
  };
}

function expandUserMenu(userName: string) {
  let el: HTMLElement | null = screen.getByText(userName);
  let expandButton: HTMLButtonElement | null = null;
  while (el && !expandButton) {
    expandButton = el.querySelector('button.ml-4');
    el = el.parentElement;
  }
  expect(expandButton).toBeTruthy();
  fireEvent.click(expandButton as HTMLButtonElement);
}

async function renderTeam() {
  render(<Team />);
  await waitFor(() => expect(screen.getByText('Dev One')).toBeInTheDocument());
}

function optionValues(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll('option')).map((o) => o.getAttribute('value') as string);
}

describe('Team page as an org-admin (CIT-567)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    asOrgAdmin();
    svc().listUsers.mockResolvedValue(users);
    svc().listAvailableRoles.mockResolvedValue(ALL_ROLES);
    // The backend returns the caller's own organisation only.
    svc().listOrganizations.mockResolvedValue([mockOrgs[0]]);
    svc().adminCreateUser.mockResolvedValue({ success: true, message: 'ok' });
    svc().assignUserRole.mockResolvedValue({ success: true });
    svc().adminResetUserPassword.mockResolvedValue({ success: true, message: 'ok' });
  });

  test('Add User offers no organisation selector and locks the organisation to the caller', async () => {
    await renderTeam();
    fireEvent.click(screen.getByRole('button', { name: /add user/i }));

    const dialog = screen.getByTestId('dialog');
    expect(screen.queryByText('Select an organization...')).not.toBeInTheDocument();
    const locked = screen.getByTestId('locked-organization') as HTMLInputElement;
    expect(locked.value).toBe('Acme');
    expect(locked.readOnly).toBe(true);
    expect(optionValues(dialog)).not.toContain('Globex');
  });

  test('the role picker in Add User offers no admin or org-admin role', async () => {
    await renderTeam();
    fireEvent.click(screen.getByRole('button', { name: /add user/i }));

    const roles = optionValues(screen.getByTestId('dialog'));
    expect(roles).toEqual(['architect', 'developer', 'viewer']);
    expect(roles).not.toContain('admin');
    expect(roles).not.toContain('org-admin');
  });

  test('the role picker in the Change Role dialog offers no admin or org-admin role', async () => {
    await renderTeam();
    expandUserMenu('Dev One');
    fireEvent.click(screen.getByRole('button', { name: /change role/i }));

    const roles = optionValues(screen.getByTestId('dialog'));
    expect(roles).toEqual(['architect', 'developer', 'viewer']);
    expect(screen.queryByText('Select an organization...')).not.toBeInTheDocument();
    expect((screen.getByTestId('locked-organization') as HTMLInputElement).value).toBe('Acme');
  });

  test('Create User always sends the caller organisation', async () => {
    await renderTeam();
    fireEvent.click(screen.getByRole('button', { name: /add user/i }));
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByLabelText('First Name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Last Name'), { target: { value: 'Person' } });
    fireEvent.click(screen.getByRole('button', { name: /create user/i }));

    await waitFor(() => expect(svc().adminCreateUser).toHaveBeenCalledTimes(1));
    expect(svc().adminCreateUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'new@example.com', organization: 'Acme' }),
    );
  });

  test('assigning a role to a pending user sends the caller organisation', async () => {
    await renderTeam();
    fireEvent.click(screen.getByRole('button', { name: /assign role/i }));
    expect((screen.getByTestId('locked-organization') as HTMLInputElement).value).toBe('Acme');
    expect(screen.getByRole('button', { name: /^assign$/i })).toBeDisabled();

    fireEvent.click(screen.getByTestId('select')); // chooses `developer`
    fireEvent.click(screen.getByRole('button', { name: /^assign$/i }));

    await waitFor(() => expect(svc().assignUserRole).toHaveBeenCalledTimes(1));
    expect(svc().assignUserRole).toHaveBeenCalledWith({
      userId: 'lobby1',
      role: 'developer',
      organization: 'Acme',
    });
  });

  test.each([
    ['oa2', 'Peer OrgAdmin'],
    ['pa1', 'Platform Admin'],
  ])('actions on %s (admin tier) are disabled with the reason', async (userId, name) => {
    await renderTeam();
    const locked = screen.getByTestId(`locked-actions-${userId}`);
    const button = locked.querySelector('button') as HTMLButtonElement;
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-label', expect.stringContaining(ADMIN_TIER_TARGET_MESSAGE));

    // Focus opens the tooltip that carries the reason.
    fireEvent.focus(locked);
    expect((await screen.findAllByText(ADMIN_TIER_TARGET_MESSAGE)).length).toBeGreaterThan(0);
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  test('actions on a developer stay available', async () => {
    await renderTeam();
    expect(screen.queryByTestId('locked-actions-dev1')).not.toBeInTheDocument();
    expandUserMenu('Dev One');
    expect(screen.getByRole('button', { name: /change role/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /remove role/i })).toBeEnabled();
  });

  test('the caller cannot change or remove its own role', async () => {
    await renderTeam();
    expect(screen.queryByTestId('locked-actions-oa1')).not.toBeInTheDocument();
    expandUserMenu('Self OrgAdmin');
    expect(screen.getAllByText('Change Password').length).toBeGreaterThan(0);
    expect(screen.getByTestId('own-role-locked')).toHaveTextContent(OWN_ROLE_LOCKED_MESSAGE);
    expect(screen.getByRole('button', { name: /change role/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /remove role/i })).toBeDisabled();
  });

  test('platform-only controls are hidden: no Change Organization, no organisation create or delete', async () => {
    await renderTeam();
    expandUserMenu('Dev One');
    expect(screen.queryByText('Change Organization')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /manage organizations/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /organization settings/i }));
    expect(screen.queryByRole('button', { name: /add organization/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('tag-policy-org-1')).toBeInTheDocument();
    expect(screen.queryByTestId('enforcement-control')).not.toBeInTheDocument();
    expect(screen.queryByTestId('external-id-control')).not.toBeInTheDocument();
    expect(screen.queryByTestId('trusted-accounts-control')).not.toBeInTheDocument();
    expect(screen.queryByText('Globex')).not.toBeInTheDocument();
  });

  test('the backend "Access denied" refusal is a fixed toast that names no organisation', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    svc().adminResetUserPassword.mockRejectedValue(new Error('Access denied'));
    await renderTeam();
    expandUserMenu('Dev One');
    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(ACCESS_DENIED_MESSAGE));
    expect(ACCESS_DENIED_MESSAGE).not.toMatch(/Globex/);
    expect(screen.queryByText('Access denied')).not.toBeInTheDocument();
  });

  test('another backend refusal still shows inline, not as the access-denied toast', async () => {
    svc().removeUserRole.mockRejectedValue(
      new Error('Organisation administrators cannot grant or remove the admin or org-admin role'),
    );
    await renderTeam();
    expandUserMenu('Dev One');
    fireEvent.click(screen.getByRole('button', { name: /remove role/i }));
    const dialog = screen.getByTestId('alert-dialog');
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find((b) => /remove role/i.test(b.textContent || ''))!,
    );

    expect(await screen.findByText(/cannot grant or remove the admin or org-admin role/i)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  test('an org-admin sees only users of its own organisation, even if a foreign row arrives', async () => {
    svc().listUsers.mockResolvedValue([...users, mkUser('x1', 'Foreign Dev', 'developer', 'Globex')]);
    await renderTeam();
    expect(screen.queryByText('Foreign Dev')).not.toBeInTheDocument();
  });
});

describe('Team page as a platform admin keeps every control (CIT-567)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    asPlatformAdmin();
    svc().listUsers.mockResolvedValue(users);
    svc().listAvailableRoles.mockResolvedValue(ALL_ROLES);
    svc().listOrganizations.mockResolvedValue(mockOrgs);
  });

  test('Add User has the organisation selector and the admin-tier roles', async () => {
    await renderTeam();
    fireEvent.click(screen.getByRole('button', { name: /add user/i }));

    const dialog = screen.getByTestId('dialog');
    expect(screen.getByText('Select an organization...')).toBeInTheDocument();
    expect(screen.queryByTestId('locked-organization')).not.toBeInTheDocument();
    expect(optionValues(dialog)).toEqual(expect.arrayContaining(['admin', 'org-admin', 'Acme', 'Globex']));
  });

  test('an admin can act on another admin and on an org-admin', async () => {
    await renderTeam();
    expect(screen.queryByTestId('locked-actions-oa2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('locked-actions-pa1')).not.toBeInTheDocument();
  });

  test('Manage Organizations, Add Organization and Change Organization are present', async () => {
    await renderTeam();
    expandUserMenu('Dev One');
    expect(screen.getAllByText('Change Organization').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /manage organizations/i }));
    expect(screen.getByRole('button', { name: /add organization/i })).toBeInTheDocument();
    expect(screen.getAllByTestId('enforcement-control').length).toBeGreaterThan(0);
  });
});
