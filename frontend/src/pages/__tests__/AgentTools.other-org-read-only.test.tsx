/**
 * AgentTools: another organisation's tools are read-only for the platform
 * admin (CIT-657 PR 3).
 */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };
const REASON = 'Read-only: belongs to another organisation';

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: Kids) => React.createElement('div', null, children),
}));
jest.mock('@/components/CreateToolWizard', () => ({ CreateToolWizard: () => null }));
jest.mock('@/components/DataStoreToolWizard', () => ({ DataStoreToolWizard: () => null }));
jest.mock('@/components/IntegrationToolWizard', () => ({ IntegrationToolWizard: () => null }));
jest.mock('@/components/DataPipelineWizard', () => ({ DataPipelineWizard: () => null }));
jest.mock('@/components/FabricationButton', () => ({ FabricationButton: () => null }));
jest.mock('@/components/FabricationTray', () => ({ FabricationTray: () => null }));
jest.mock('@/components/ToolTestingSandbox', () => ({ ToolTestingSandbox: () => null }));
jest.mock('@/hooks/useFabricatorQueue', () => ({
  useFabricatorQueue: () => ({ queueItems: [], reload: jest.fn(), addPendingItem: jest.fn() }),
}));

let orgContext: Record<string, unknown>;
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => orgContext,
}));

jest.mock('@/services/toolConfigService', () => ({
  toolConfigService: {
    listToolConfigs: jest.fn(),
    listToolOrgIds: jest.fn(),
    updateToolConfig: jest.fn(),
  },
}));

import { Tools } from '../AgentTools';
import { toolConfigService } from '../../services/toolConfigService';

const svc = toolConfigService as jest.Mocked<typeof toolConfigService>;

// A Registry-backed active tool offers Deprecate, and the Run sandbox.
const tool = (toolId: string, name: string) => ({
  toolId,
  state: 'active',
  registryStatus: 'APPROVED',
  config: { name, version: 'v1' },
  categories: ['utility'],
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
  svc.listToolConfigs.mockResolvedValue([
    tool('own-1', 'Own Tool'),
    tool('other-1', 'Other Tool'),
  ] as never);
  svc.listToolOrgIds.mockResolvedValue({ 'own-1': 'org-A', 'other-1': 'org-B' });
});

describe('AgentTools: platform admin and another organisation', () => {
  it('disables the writes on an org-B tool for an org-A admin, with the reason', async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<Tools />);
    const other = await cardOf('Other Tool');
    await waitFor(() =>
      expect(other.getByRole('button', { name: /deprecate/i })).toBeDisabled(),
    );
    expect(other.getByRole('button', { name: /deprecate/i })).toHaveAccessibleDescription(REASON);
    expect(other.getByText(REASON)).toBeInTheDocument();
  });

  it("leaves an org-A tool's controls enabled", async () => {
    asUser('admin', 'org-A', 'org-A');
    render(<Tools />);
    const own = await cardOf('Own Tool');
    await waitFor(() => expect(svc.listToolOrgIds).toHaveBeenCalled());
    expect(own.getByRole('button', { name: /deprecate/i })).toBeEnabled();
    expect(own.queryByText(REASON)).not.toBeInTheDocument();
  });

  it('makes every tool read-only, with a notice, for an admin with no claim', async () => {
    asUser('admin', 'Default', null);
    render(<Tools />);
    const own = await cardOf('Own Tool');
    expect(own.getByRole('button', { name: /deprecate/i })).toBeDisabled();
    expect(screen.getByText(/An operator must assign a membership/)).toBeInTheDocument();
    expect(svc.listToolOrgIds).not.toHaveBeenCalled();
  });

  it.each(['architect', 'developer'])('changes nothing for %s', async (role) => {
    asUser(role, 'org-A', 'org-A');
    render(<Tools />);
    const other = await cardOf('Other Tool');
    expect(other.getByRole('button', { name: /deprecate/i })).toBeEnabled();
    expect(svc.listToolOrgIds).not.toHaveBeenCalled();
    expect(screen.queryByText(/must assign a membership/)).not.toBeInTheDocument();
  });
});
