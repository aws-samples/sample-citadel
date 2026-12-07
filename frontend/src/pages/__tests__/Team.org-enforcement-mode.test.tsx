/**
 * Team page — per-organisation enforcement mode control in the Manage
 * Organizations modal: mounted for admins only, fed the deployment mode, and
 * the updated organisation is merged into the list in place.
 */
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  LabelHTMLAttributes,
  ReactNode,
} from 'react';
import type { OrgEnforcementModeControlProps } from '@/components/governance/OrgEnforcementModeControl';
import type { OrgExternalIdControlProps } from '@/components/governance/OrgExternalIdControl';
import type { OrgTrustedAccountsControlProps } from '@/components/governance/OrgTrustedAccountsControl';

jest.mock('@/components/ui/card', () => ({
  Card: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick, disabled, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
}));
jest.mock('@/components/ui/accordion', () => ({
  Accordion: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AccordionItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AccordionTrigger: ({ children, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick}>{children}</button>
  ),
  AccordionContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children, value }: { children?: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? <div data-testid="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));
jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/TagPolicyEditor', () => ({
  TagPolicyEditor: () => null,
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/governance/OrgEnforcementModeControl', () => ({
  OrgEnforcementModeControl: (props: OrgEnforcementModeControlProps) => (
    <div
      data-testid={`mode-control-${props.org.orgId}`}
      data-admin={String(props.isAdmin)}
      data-deployment={props.deploymentMode ?? ''}
      data-mode={props.org.enforcementMode ?? ''}
    >
      <button
        onClick={() =>
          props.onChanged?.({
            ...props.org,
            enforcementMode: 'strict',
            enforcementEffectiveAt: '2026-12-01T00:00:00Z',
          })
        }
      >
        {`apply-${props.org.orgId}`}
      </button>
    </div>
  ),
}));

jest.mock('@/components/governance/OrgExternalIdControl', () => ({
  OrgExternalIdControl: (props: OrgExternalIdControlProps) => (
    <div
      data-testid={`external-id-control-${props.org.orgId}`}
      data-admin={String(props.isAdmin)}
      data-name={props.org.name}
    />
  ),
}));

jest.mock('@/components/governance/OrgTrustedAccountsControl', () => ({
  OrgTrustedAccountsControl: (props: OrgTrustedAccountsControlProps) => (
    <div
      data-testid={`trusted-accounts-control-${props.org.orgId}`}
      data-admin={String(props.isAdmin)}
      data-architect={String(props.isArchitect)}
      data-ids={(props.org.trustedCrossAccountRoleArns ?? []).join(',')}
    >
      <button
        onClick={() =>
          props.onChanged?.({
            orgId: props.org.orgId,
            name: props.org.name,
            trustedCrossAccountRoleArns: ['arn:aws:iam::444455556666:role/x'],
          })
        }
      >
        {`trust-${props.org.orgId}`}
      </button>
    </div>
  ),
}));

let mockGovernanceMode: { enforce: string } | null = { enforce: 'shadow' };
jest.mock('@/hooks/useGovernanceMode', () => ({
  useGovernanceMode: () => ({
    mode: mockGovernanceMode,
    loading: false,
    error: null,
    refresh: jest.fn(),
  }),
}));

let mockIsAdmin = true;
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    selectedOrganization: 'Default',
    currentUser: {
      userId: 'u1',
      username: 'admin@example.com',
      role: mockIsAdmin ? 'admin' : 'developer',
    },
    isAdmin: mockIsAdmin,
  }),
}));

const mockUsers = [
  {
    userId: 'u1',
    email: 'admin@example.com',
    name: 'Admin User',
    givenName: 'Admin',
    familyName: 'User',
    role: 'admin',
    organization: 'Default',
    status: 'CONFIRMED',
    createdAt: '2025-01-01',
    enabled: true,
  },
];
const mockOrgs = [
  {
    orgId: 'org-1',
    name: 'Default',
    description: 'Default organization',
    createdAt: '2025-01-01',
    enforcementMode: null,
    enforcementEffectiveAt: null,
    trustedCrossAccountIds: [],
    trustedCrossAccountRoleArns: [],
  },
  {
    orgId: 'org-2',
    name: 'Acme',
    description: 'Acme organization',
    createdAt: '2025-01-01',
    enforcementMode: 'shadow',
    enforcementEffectiveAt: '2026-06-01T00:00:00Z',
    trustedCrossAccountIds: ['111111111111'],
    trustedCrossAccountRoleArns: ['arn:aws:iam::111111111111:role/x'],
  },
];

jest.mock('@/services/userManagementService', () => ({
  userManagementService: {
    listUsers: jest.fn(),
    listAvailableRoles: jest.fn(),
    listOrganizations: jest.fn(),
  },
}));

import { toast } from 'sonner';
import { userManagementService } from '@/services/userManagementService';
import { Team } from '../Team';

const mockUserManagement = userManagementService as jest.Mocked<typeof userManagementService>;

async function openManageOrganizations() {
  await waitFor(() => expect(screen.getByText('Admin User')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /manage organizations/i }));
  await waitFor(() => expect(screen.getByTestId('dialog')).toBeInTheDocument());
}

describe('Team page — organisation enforcement mode control', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAdmin = true;
    mockGovernanceMode = { enforce: 'shadow' };
    mockUserManagement.listUsers.mockResolvedValue(mockUsers);
    mockUserManagement.listAvailableRoles.mockResolvedValue(['admin', 'developer', 'viewer']);
    mockUserManagement.listOrganizations.mockResolvedValue(mockOrgs as never);
  });

  test('renders one control per organisation row for an admin', async () => {
    render(<Team />);
    await openManageOrganizations();

    expect(screen.getByTestId('mode-control-org-1')).toHaveAttribute('data-admin', 'true');
    expect(screen.getByTestId('mode-control-org-2')).toHaveAttribute('data-mode', 'shadow');
  });

  test('passes the deployment mode to each control', async () => {
    render(<Team />);
    await openManageOrganizations();

    expect(screen.getByTestId('mode-control-org-1')).toHaveAttribute('data-deployment', 'shadow');
    expect(screen.getByTestId('mode-control-org-2')).toHaveAttribute('data-deployment', 'shadow');
  });

  test('passes no deployment mode while it is unavailable', async () => {
    mockGovernanceMode = null;
    render(<Team />);
    await openManageOrganizations();

    expect(screen.getByTestId('mode-control-org-1')).toHaveAttribute('data-deployment', '');
  });

  test('does not offer Manage Organizations, and so no control, to a non-admin', async () => {
    mockIsAdmin = false;
    render(<Team />);
    await waitFor(() => expect(mockUserManagement.listOrganizations).toHaveBeenCalled());
    await act(async () => {});

    expect(screen.queryByRole('button', { name: /manage organizations/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('mode-control-org-1')).not.toBeInTheDocument();
  });

  test('merges the updated organisation into its row and keeps the modal open', async () => {
    render(<Team />);
    await openManageOrganizations();

    fireEvent.click(screen.getByText('apply-org-1'));

    await waitFor(() =>
      expect(screen.getByTestId('mode-control-org-1')).toHaveAttribute('data-mode', 'strict'),
    );
    expect(screen.getByTestId('mode-control-org-2')).toHaveAttribute('data-mode', 'shadow');
    expect(screen.getByTestId('dialog')).toBeInTheDocument();
    expect(screen.getByText('Default organization')).toBeInTheDocument();
  });

  test('tells the admin the mode was updated', async () => {
    render(<Team />);
    await openManageOrganizations();

    fireEvent.click(screen.getByText('apply-org-1'));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Enforcement mode updated for Default'),
    );
  });
});

describe('Team page — organisation external id control', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAdmin = true;
    mockGovernanceMode = { enforce: 'shadow' };
    mockUserManagement.listUsers.mockResolvedValue(mockUsers);
    mockUserManagement.listAvailableRoles.mockResolvedValue(['admin', 'developer', 'viewer']);
    mockUserManagement.listOrganizations.mockResolvedValue(mockOrgs as never);
  });

  test('renders one control per organisation row for an admin', async () => {
    render(<Team />);
    await openManageOrganizations();

    expect(screen.getByTestId('external-id-control-org-1')).toHaveAttribute('data-admin', 'true');
    expect(screen.getByTestId('external-id-control-org-2')).toHaveAttribute('data-name', 'Acme');
  });

  test('sits beside the enforcement mode control in the same row', async () => {
    render(<Team />);
    await openManageOrganizations();

    const mode = screen.getByTestId('mode-control-org-1');
    const externalId = screen.getByTestId('external-id-control-org-1');
    expect(externalId.parentElement).toBe(mode.parentElement);
  });

  test('does not offer Manage Organizations, and so no control, to a non-admin', async () => {
    mockIsAdmin = false;
    render(<Team />);
    await waitFor(() => expect(mockUserManagement.listOrganizations).toHaveBeenCalled());
    await act(async () => {});

    expect(screen.queryByTestId('external-id-control-org-1')).not.toBeInTheDocument();
  });
});

describe('Team page — organisation trusted accounts control', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsAdmin = true;
    mockGovernanceMode = { enforce: 'shadow' };
    mockUserManagement.listUsers.mockResolvedValue(mockUsers);
    mockUserManagement.listAvailableRoles.mockResolvedValue(['admin', 'developer', 'viewer']);
    mockUserManagement.listOrganizations.mockResolvedValue(mockOrgs as never);
  });

  test('renders one control per organisation row for an admin', async () => {
    render(<Team />);
    await openManageOrganizations();

    expect(screen.getByTestId('trusted-accounts-control-org-1')).toHaveAttribute(
      'data-admin',
      'true',
    );
    expect(screen.getByTestId('trusted-accounts-control-org-2')).toHaveAttribute(
      'data-ids',
      'arn:aws:iam::111111111111:role/x',
    );
  });

  test('sits beside the enforcement mode and external id controls in the same row', async () => {
    render(<Team />);
    await openManageOrganizations();

    const mode = screen.getByTestId('mode-control-org-1');
    const trusted = screen.getByTestId('trusted-accounts-control-org-1');
    expect(trusted.parentElement).toBe(mode.parentElement);
  });

  test('does not offer Manage Organizations, and so no control, to a non-admin', async () => {
    mockIsAdmin = false;
    render(<Team />);
    await waitFor(() => expect(mockUserManagement.listOrganizations).toHaveBeenCalled());
    await act(async () => {});

    expect(screen.queryByTestId('trusted-accounts-control-org-1')).not.toBeInTheDocument();
  });

  test('merges only the registered role ARNs into the row and keeps the enforcement fields', async () => {
    render(<Team />);
    await openManageOrganizations();

    fireEvent.click(screen.getByText('trust-org-2'));

    await waitFor(() =>
      expect(screen.getByTestId('trusted-accounts-control-org-2')).toHaveAttribute(
        'data-ids',
        'arn:aws:iam::444455556666:role/x',
      ),
    );
    expect(screen.getByTestId('mode-control-org-2')).toHaveAttribute('data-mode', 'shadow');
    expect(screen.getByTestId('dialog')).toBeInTheDocument();
  });

  test('tells the admin the trusted accounts were updated', async () => {
    render(<Team />);
    await openManageOrganizations();

    fireEvent.click(screen.getByText('trust-org-1'));

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Trusted roles updated for Default'),
    );
  });
});
