/**
 * AgentCatalog with a null list element (CIT-802).
 *
 * One agent row the schema nulls (AppSync answers null for that element) must
 * not blank the page: the other agents are listed and a notice says how many
 * were skipped. This test runs the real agentConfigService against a mocked
 * transport that answers with a null element.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

type Kids = { children?: React.ReactNode };
const box = (testId: string) => () => React.createElement('div', { 'data-testid': testId });

// Mock the page's children; the agent service and the page stay real.
jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: Kids) => React.createElement('button', null, children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: Kids) => React.createElement('span', null, children),
}));
jest.mock('@/components/ui/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));
jest.mock('@/components/PageContainer', () => ({
  PageContainer: ({ children }: Kids) => React.createElement('div', null, children),
}));
jest.mock('@/components/SearchInput', () => ({
  SearchInput: () => React.createElement('input', { 'data-testid': 'search' }),
}));
jest.mock('@/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: Kids) => React.createElement('div', null, children),
}));
jest.mock('@/components/AgentDetails', () => ({ AgentDetails: box('agent-details') }));
jest.mock('@/components/CreateAgentWizard', () => ({ CreateAgentWizard: box('create-agent-wizard') }));
jest.mock('@/components/ImportAgentWizard', () => ({ ImportAgentWizard: box('import-agent-wizard') }));
jest.mock('@/components/TaskRunner', () => ({ TaskRunner: box('task-runner') }));
jest.mock('@/components/FabricationButton', () => ({ FabricationButton: box('fabrication-button') }));
jest.mock('@/components/FabricationTray', () => ({ FabricationTray: box('fabrication-tray') }));
jest.mock('@/components/AgentCard', () => ({
  AgentCard: ({ agent }: { agent: { agentId: string } }) =>
    React.createElement('div', { 'data-testid': `agent-card-${agent.agentId}` }, agent.agentId),
}));
jest.mock('@/hooks/useFabricatorQueue', () => ({
  useFabricatorQueue: () => ({ queueItems: [], reload: jest.fn(), addPendingItem: jest.fn() }),
}));
jest.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ currentUser: { role: 'admin' }, selectedOrganization: 'org-1' }),
}));

jest.mock('@/services/server', () => ({
  __esModule: true,
  default: { query: jest.fn(), mutate: jest.fn(), subscribe: jest.fn() },
}));

import { AgentCatalog } from '../AgentCatalog';
import serverService from '../../services/server';
import { clearAll as clearQueryCache } from '../../services/queryCache';

const agent = (id: string) => ({
  agentId: id,
  config: JSON.stringify({ name: id }),
  state: 'active',
  categories: [],
});

describe('AgentCatalog — a null element in the agent list', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearQueryCache();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists the other agents and shows no error', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1'), null, agent('a-2')],
    });

    render(<AgentCatalog />);

    expect(await screen.findByTestId('agent-card-a-1')).toBeInTheDocument();
    expect(screen.getByTestId('agent-card-a-2')).toBeInTheDocument();
    expect(screen.queryByText(/null|cannot read|failed to load/i)).not.toBeInTheDocument();
  });

  it('shows a notice with the number of skipped agents', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1'), null, null],
    });

    render(<AgentCatalog />);

    expect(
      await screen.findByText('2 agents could not be loaded and are not shown.'),
    ).toBeInTheDocument();
  });

  it('names one skipped agent in the singular', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1'), null],
    });

    render(<AgentCatalog />);

    expect(
      await screen.findByText('1 agent could not be loaded and is not shown.'),
    ).toBeInTheDocument();
  });

  it('shows no notice when no element is null', async () => {
    (serverService.query as jest.Mock).mockResolvedValue({
      listAgentConfigs: [agent('a-1')],
    });

    render(<AgentCatalog />);

    await screen.findByTestId('agent-card-a-1');
    expect(screen.queryByText(/could not be loaded/i)).not.toBeInTheDocument();
  });
});
