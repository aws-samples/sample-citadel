/**
 * AgentCatalog: another organisation's agents are read-only for the platform
 * admin (CIT-657 PR 3). The server stays the authority; this stops the UI
 * offering writes it will refuse once PRs 4 to 6 confine them.
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };
const REASON = 'Read-only: belongs to another organisation';

jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: Kids) => React.createElement('div', null, children),
}));
jest.mock('@/components/AgentDetails', () => ({ AgentDetails: () => null }));
jest.mock('@/components/CreateAgentWizard', () => ({ CreateAgentWizard: () => null }));
jest.mock('@/components/ImportAgentWizard', () => ({ ImportAgentWizard: () => null }));
jest.mock('@/components/TaskRunner', () => ({ TaskRunner: () => null }));
jest.mock('@/components/FabricationButton', () => ({ FabricationButton: () => null }));
jest.mock('@/components/FabricationTray', () => ({ FabricationTray: () => null }));
jest.mock('@/hooks/useFabricatorQueue', () => ({
  useFabricatorQueue: () => ({ queueItems: [], reload: jest.fn(), addPendingItem: jest.fn() }),
}));

let orgContext: Record<string, unknown>;
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => orgContext,
}));

jest.mock('@/services/agentConfigService', () => ({
  agentConfigService: {
    listAgentConfigs: jest.fn(),
    listAgentOrgIds: jest.fn(),
    updateAgentConfig: jest.fn(),
    deleteAgentConfig: jest.fn(),
  },
}));

import { AgentCatalog } from '../AgentCatalog';
import { agentConfigService } from '../../services/agentConfigService';

const svc = agentConfigService as jest.Mocked<typeof agentConfigService>;

// An inactive Registry record offers Deprecate, Configure and Delete.
const agent = (agentId: string, name: string) => ({
  agentId,
  name,
  state: 'inactive',
  registryStatus: 'REJECTED',
  config: { name, version: 'v1' },
  categories: [],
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
  svc.listAgentConfigs.mockResolvedValue([
    agent('own-1', 'Own Agent'),
    agent('other-1', 'Other Agent'),
  ] as never);
  svc.listAgentOrgIds.mockResolvedValue({ 'own-1': 'org-A', 'other-1': 'org-B' });
});

describe('AgentCatalog: platform admin and another organisation', () => {
  it('disables every write on an org-B agent for an org-A admin, with the reason', async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<AgentCatalog />);
    const other = await cardOf('Other Agent');
    await waitFor(() =>
      expect(other.getByRole('button', { name: 'Delete' })).toBeDisabled(),
    );
    for (const name of ['Deprecate', 'Configure', 'Delete']) {
      const button = other.getByRole('button', { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(REASON);
    }
  });

  it('shows the reason as text a keyboard user can focus', async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<AgentCatalog />);
    const other = await cardOf('Other Agent');
    const note = await other.findByText(REASON);
    note.focus();
    expect(note).toHaveFocus();
  });

  it("leaves an org-A agent's controls enabled", async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<AgentCatalog />);
    const own = await cardOf('Own Agent');
    await waitFor(() => expect(svc.listAgentOrgIds).toHaveBeenCalled());
    for (const name of ['Deprecate', 'Configure', 'Delete']) {
      expect(own.getByRole('button', { name })).toBeEnabled();
    }
    expect(own.queryByText(REASON)).not.toBeInTheDocument();
  });

  it('uses the token claim, not the attribute, as the admin organisation', async () => {
    asUser('admin', 'org-A', 'org-B');
    render(<AgentCatalog />);
    const own = await cardOf('Own Agent');
    await waitFor(() =>
      expect(own.getByRole('button', { name: 'Delete' })).toBeDisabled(),
    );
    const other = await cardOf('Other Agent');
    expect(other.getByRole('button', { name: 'Delete' })).toBeEnabled();
  });

  it('keeps the list readable when the organisation lookup fails', async () => {
    asUser('admin', 'org-A', 'org-A');
    svc.listAgentOrgIds.mockRejectedValue(new Error('boom'));
    render(<AgentCatalog />);
    const other = await cardOf('Other Agent');
    expect(other.getByRole('button', { name: 'Delete' })).toBeEnabled();
  });

  it('makes every agent read-only, with a notice, for an admin with no claim', async () => {
    asUser('admin', 'Default', null);
    render(<AgentCatalog />);
    const own = await cardOf('Own Agent');
    expect(own.getByRole('button', { name: 'Delete' })).toBeDisabled();
    const other = await cardOf('Other Agent');
    expect(other.getByRole('button', { name: 'Configure' })).toBeDisabled();
    expect(
      screen.getByText(/An operator must assign a membership/),
    ).toBeInTheDocument();
    expect(svc.listAgentOrgIds).not.toHaveBeenCalled();
  });

  it.each(['architect', 'developer'])(
    'changes nothing for %s and does not ask for organisations',
    async (role) => {
      asUser(role, 'org-A', 'org-A');
      render(<AgentCatalog />);
      const other = await cardOf('Other Agent');
      for (const button of other.queryAllByRole('button')) {
        expect(button).toBeEnabled();
      }
      expect(other.queryByText(REASON)).not.toBeInTheDocument();
      expect(svc.listAgentOrgIds).not.toHaveBeenCalled();
      expect(screen.queryByText(/must assign a membership/)).not.toBeInTheDocument();
    },
  );
});
