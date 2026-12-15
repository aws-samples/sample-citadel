/**
 * AgentApps: another organisation's apps are read-only for the platform admin
 * (CIT-657 PR 3). The list's write is Delete app.
 */
import React from 'react';
import { render, screen, within, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };
type Item = Kids & { onSelect?: () => void; disabled?: boolean };
const REASON = 'Read-only: belongs to another organisation';

jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: Kids) => React.createElement('div', null, children),
}));
jest.mock('@/components/SearchInput', () => ({
  SearchInput: (props: React.InputHTMLAttributes<HTMLInputElement>) => React.createElement('input', props),
}));
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));
// The real menu opens on pointer events and renders in a portal.
jest.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: Kids) => React.createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: Kids) => children,
  DropdownMenuContent: ({ children }: Kids) => React.createElement('div', { role: 'menu' }, children),
  DropdownMenuItem: ({ children, onSelect, disabled, ...rest }: Item) =>
    React.createElement(
      'button',
      { role: 'menuitem', onClick: onSelect, disabled, ...rest },
      children,
    ),
}));

let orgContext: Record<string, unknown>;
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => orgContext,
}));

jest.mock('@/services/appApiService', () => ({
  appApiService: { listApps: jest.fn(), deleteApp: jest.fn(), unpublishApp: jest.fn() },
}));
jest.mock('@/utils/appFilters', () => ({
  filterAppsBySearch: (apps: unknown[]) => apps,
  filterAppsByStatus: (apps: unknown[]) => apps,
}));

import { AgentApps } from '../AgentApps';
import { appApiService } from '../../services/appApiService';

const listApps = appApiService.listApps as jest.Mock;

const app = (appId: string, name: string, orgId: string) => ({
  appId, orgId, name, description: 'd', status: 'DRAFT', createdBy: 'creator',
  workflowIds: [], agentBindings: [], updatedAt: '2024-01-01T00:00:00Z',
});

const asUser = (role: string, organization: string | null, claim?: string | null) => {
  orgContext = {
    currentUser: { userId: 'u1', role, organization },
    isAdmin: role === 'admin',
    organizationClaim: claim,
    selectedOrganization: 'All Organizations',
  };
};

const cardOf = async (name: string) => {
  const title = await screen.findByText(name);
  return within(title.closest('[data-slot="card"]') as HTMLElement);
};

beforeEach(() => {
  jest.clearAllMocks();
  listApps.mockResolvedValue({
    items: [app('a-1', 'Own App', 'org-A'), app('b-1', 'Other App', 'org-B')],
  });
});

describe('AgentApps: platform admin and another organisation', () => {
  it("disables Delete on an org-B app and explains why; org-A's stays enabled", async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<AgentApps />);
    const other = await cardOf('Other App');
    const del = other.getByRole('menuitem', { name: /Delete app/ });
    expect(del).toBeDisabled();
    expect(del).toHaveAccessibleDescription(REASON);
    const own = await cardOf('Own App');
    expect(own.getByRole('menuitem', { name: /Delete app/ })).toBeEnabled();
    expect(own.queryByText(REASON)).not.toBeInTheDocument();
  });

  it('gives the reason as a note outside the menu item that a keyboard user can focus', async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<AgentApps />);
    const other = await cardOf('Other App');
    const note = other.getByText(REASON);
    expect(note.closest('[role="menuitem"]')).toBeNull();
    note.focus();
    expect(note).toHaveFocus();
    const own = await cardOf('Own App');
    expect(own.queryByText(REASON)).not.toBeInTheDocument();
  });

  it('does not open the app when a key is pressed on the note', async () => {
    asUser('admin', 'org-A', 'org-A');
    const onNavigate = jest.fn();
    render(<AgentApps onNavigate={onNavigate} />);
    const other = await cardOf('Other App');
    fireEvent.keyDown(other.getByText(REASON), { key: 'Enter' });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('keeps the card readable and navigable', async () => {
    asUser('admin', 'org-A', 'org-A');
    const onNavigate = jest.fn();
    render(<AgentApps onNavigate={onNavigate} />);
    await cardOf('Other App');
    fireEvent.click(screen.getByText('Other App'));
    expect(onNavigate).toHaveBeenCalledWith('app-detail:b-1');
  });

  it('makes every app read-only, with a notice, for an admin with no claim', async () => {
    asUser('admin', 'Default', null);
    render(<AgentApps />);
    const own = await cardOf('Own App');
    expect(own.getByRole('menuitem', { name: /Delete app/ })).toBeDisabled();
    expect(screen.getByText(/An operator must assign a membership/)).toBeInTheDocument();
  });

  it('changes nothing for the creator who is not an admin', async () => {
    orgContext = {
      currentUser: { userId: 'creator', role: 'developer', organization: 'org-B' },
      isAdmin: false,
      organizationClaim: undefined,
      selectedOrganization: 'org-B',
    };
    render(<AgentApps />);
    const other = await cardOf('Other App');
    expect(other.getByRole('menuitem', { name: /Delete app/ })).toBeEnabled();
    expect(screen.queryByText(/must assign a membership/)).not.toBeInTheDocument();
  });
});
